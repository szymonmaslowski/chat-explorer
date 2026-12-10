#!/usr/bin/env python3
"""Brief writing test: how well does a small model keep a fork's Brief up to date?

Reads data/conversation.json (100 messages of a real main fork) and writes Briefs with the
`claude` command, as close to the runner's `complete` as it can be on a Mac: no tools, no MCP
servers, no session transcript saved, and only project settings (there are none in the temporary
folder), so the user's own hooks and plugins don't load. The login still works.

Variants:
  A  incremental: after every turn, the model gets the current Brief and the new messages.
  B  from scratch: at each checkpoint, a Brief from only the last 20 messages (capped).
  C  as B, with a stronger model (default sonnet), to see whether the model is the limit.
  D  as B, with thinking turned off (CLAUDE_CODE_DISABLE_THINKING=1). A, B and C leave thinking at
     the default, which is what the first run did. The log shows how many output tokens it costs.

  E  one incremental update (turn 21, from the saved turn-20 Brief) run twice with thinking on and
     twice with it off, to see why A's calls output about 4,400 tokens and B's about 500.

Round 2 uses the revised rules (RULES_V2: what the conversation handles first, standing rules and
decisions kept, asked versus done told apart):
  B2 as B, with the revised rules: does the instruction alone fix what B missed?
  C2 as C, with the revised rules: does the stronger model still keep to the length?
  F  the previous Brief plus the last 20 messages, rewritten with the revised rules (no KEEP). It runs
     every --f-every turns and at every checkpoint, each time from its own previous Brief, as the
     app's writer would. It should keep lasting facts from the old Brief while the messages correct it.

Usage:  python3 -I run.py [--only A,B,C,D,E,B2,C2,F] [--resume] [--small haiku] [--large sonnet]
                          [--f-every 4]
        --resume continues variant A after the last turn file in out/A-incremental.
Output: out/<variant>/..., and out/log.jsonl with the time and tokens of every call.
"""
import argparse, glob, json, os, re, subprocess, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'out')
CHECKPOINTS = [27, 45, 75, 99]  # indexes of the assistant message that ends each checkpoint
TAIL_MESSAGES = 20
TAIL_CHARS = 30_000
MESSAGE_CHARS = 6_000

RULES = """Rules:
- One paragraph of plain prose, 600 to 1,000 characters.
- Say what the conversation handles, what is done and decided, what is waiting for the user, and what is open.
- Keep the ids someone would need to continue: fork ids, request ids, PR numbers, commit hashes.
- Describe the state now. Replace what is outdated and drop what is finished and no longer matters.
- Write only what the messages say. Do not guess."""

RULES_V2 = """Rules:
- One paragraph of plain prose, 600 to 1,000 characters.
- Start with one sentence on what the conversation handles. Then say what is done and decided, what is waiting for the user, and what is open.
- Keep standing rules and decisions, such as where a topic is discussed or how work is merged, even when they were set long ago and nothing has changed them since.
- Keep the ids someone would need to continue: fork ids, request ids, PR numbers, commit hashes.
- Describe the state now. Replace what is outdated and drop what is finished and no longer matters.
- Write only what the messages say. When a request or card only asked for something, say it was asked, not that it happened. Do not guess."""

def render(messages):
    parts = []
    for m in messages:
        text = m['text'] if len(m['text']) <= MESSAGE_CHARS else m['text'][:MESSAGE_CHARS] + '\n[cut]'
        parts.append(f'<message role="{m["role"]}">\n{text}\n</message>')
    return '\n\n'.join(parts)

def update_prompt(brief, new_messages):
    return f"""You keep the Brief of one conversation: a short paragraph that lets someone who has not read the conversation pick it up.

The Brief now:
<brief>
{brief or '(none yet)'}
</brief>

New messages since the Brief was written:
<messages>
{render(new_messages)}
</messages>

Rewrite the Brief so it is correct after these messages.
{RULES}
- If the new messages change nothing the Brief says, reply with exactly KEEP.
Reply with the Brief only."""

def scratch_prompt(messages, rules=RULES):
    return f"""Write the Brief of one conversation: a short paragraph that lets someone who has not read the conversation pick it up. You see only its last messages.

<messages>
{render(messages)}
</messages>

{rules}
Reply with the Brief only."""

def previous_prompt(brief, messages):
    return f"""Write the Brief of one conversation: a short paragraph that lets someone who has not read the conversation pick it up. You see the Brief written earlier and the conversation's last messages, which may overlap with what the earlier Brief covers.

The earlier Brief:
<brief>
{brief or '(none yet)'}
</brief>

The last messages:
<messages>
{render(messages)}
</messages>

Write the Brief as it should be after the last message. Keep what the earlier Brief says that still holds, such as standing rules, decisions and finished work that still matters, and correct what the messages show is outdated.
{RULES_V2}
Reply with the Brief only."""

def ask(model, prompt, label, thinking=True):
    last_error = None
    for attempt in range(2):
        started = time.time()
        run = subprocess.run(
            ['claude', '-p', '--model', model, '--tools', '', '--output-format', 'json',
             '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence'],
            input=prompt, capture_output=True, text=True, cwd=tempfile.gettempdir(), timeout=300,
            env={**os.environ, **({} if thinking else {'CLAUDE_CODE_DISABLE_THINKING': '1'})},
        )
        try:
            data = json.loads(run.stdout)
        except ValueError:
            data = None
        if data and not data.get('is_error') and data.get('result'):
            usage = data.get('usage', {})
            with open(os.path.join(OUT, 'log.jsonl'), 'a') as log:
                log.write(json.dumps({
                    'label': label, 'model': model, 'thinking': thinking, 'seconds': round(time.time() - started, 1),
                    'input_tokens': usage.get('input_tokens', 0)
                    + usage.get('cache_creation_input_tokens', 0)
                    + usage.get('cache_read_input_tokens', 0),
                    'output_tokens': usage.get('output_tokens', 0),
                }) + '\n')
            return data['result'].strip()
        last_error = (data or {}).get('result') or run.stderr[-300:] or 'no output'
        time.sleep(3)
    raise SystemExit(f'{label}: the claude command failed: {last_error}')

def turns_of(messages):
    turns, pending = [], []
    for index, message in enumerate(messages):
        pending.append(message)
        if message['role'] == 'assistant':
            turns.append({'end': index, 'messages': pending})
            pending = []
    return turns

def save(variant, name, text):
    folder = os.path.join(OUT, variant)
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, name), 'w') as handle:
        handle.write(text + '\n')

def tail(messages, end):
    chosen = messages[max(0, end + 1 - TAIL_MESSAGES): end + 1]
    while len(chosen) > 2 and sum(len(m['text']) for m in chosen) > TAIL_CHARS:
        chosen = chosen[1:]
    return chosen

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--only', default='A,B,C,D')
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--small', default='haiku')
    parser.add_argument('--large', default='sonnet')
    parser.add_argument('--f-every', type=int, default=4)
    args = parser.parse_args()
    wanted = set(args.only.split(','))
    os.makedirs(OUT, exist_ok=True)
    messages = json.load(open(os.path.join(HERE, 'data', 'conversation.json')))
    turns = turns_of(messages)
    if 'A' in wanted:
        brief, kept, done = '', 0, 0
        if args.resume:
            files = sorted(glob.glob(os.path.join(OUT, 'A-incremental', 'turn-*.md')))
            if files:
                done = int(re.search(r'turn-(\d+)', files[-1]).group(1))
                brief = open(files[-1]).read().strip()
                print(f'A resumes after turn {done}', flush=True)
        for number, turn in enumerate(turns, 1):
            if number <= done:
                continue
            answer = ask(args.small, update_prompt(brief, turn['messages']), f'A turn {number}')
            if answer.strip('. ').upper() == 'KEEP' and brief:
                kept += 1
            else:
                brief = answer
            save('A-incremental', f'turn-{number:02d}.md', brief)
            if turn['end'] in CHECKPOINTS:
                save('A-incremental', f'checkpoint-C{CHECKPOINTS.index(turn["end"]) + 1}.md', brief)
            print(f'A {number}/{len(turns)} brief {len(brief)} characters', flush=True)
        print(f'A done: the model answered KEEP {kept} times of {len(turns)}', flush=True)
    if 'E' in wanted:
        brief = open(os.path.join(OUT, 'A-incremental', 'turn-20.md')).read().strip()
        prompt = update_prompt(brief, turns[20]['messages'])
        for round_number in (1, 2):
            for thinking in (True, False):
                answer = ask(args.small, prompt, f'E turn 21 round {round_number}', thinking)
                save('E-thinking', f'round{round_number}-{"on" if thinking else "off"}.md', answer)
                print(f'E round {round_number} thinking {thinking}: {len(answer)} characters', flush=True)
    for variant, model, thinking in (('B', args.small, True), ('C', args.large, True), ('D', args.small, False)):
        if variant not in wanted:
            continue
        for number, end in enumerate(CHECKPOINTS, 1):
            brief = ask(model, scratch_prompt(tail(messages, end)), f'{variant} C{number}', thinking)
            save(f'{variant}-scratch-{model}' + ('' if thinking else '-nothinking'), f'checkpoint-C{number}.md', brief)
            print(f'{variant} C{number} brief {len(brief)} characters', flush=True)
    for variant, model in (('B2', args.small), ('C2', args.large)):
        if variant not in wanted:
            continue
        for number, end in enumerate(CHECKPOINTS, 1):
            brief = ask(model, scratch_prompt(tail(messages, end), RULES_V2), f'{variant} C{number}')
            save(f'{variant}-scratch-{model}-rules2', f'checkpoint-C{number}.md', brief)
            print(f'{variant} C{number} brief {len(brief)} characters', flush=True)
    if 'F' in wanted:
        brief, calls = '', 0
        for number, turn in enumerate(turns, 1):
            if turn['end'] > CHECKPOINTS[-1]:
                break
            at_checkpoint = turn['end'] in CHECKPOINTS
            if number % args.f_every and not at_checkpoint:
                continue
            brief = ask(args.small, previous_prompt(brief, tail(messages, turn['end'])), f'F turn {number}')
            calls += 1
            save(f'F-previous-{args.small}', f'turn-{number:02d}.md', brief)
            if at_checkpoint:
                save(f'F-previous-{args.small}', f'checkpoint-C{CHECKPOINTS.index(turn["end"]) + 1}.md', brief)
            print(f'F {number}/{len(turns)} brief {len(brief)} characters', flush=True)
        print(f'F done: {calls} calls', flush=True)

main()
