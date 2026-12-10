# Brief writing test

Tests how well a small model can write and keep up to date a fork's Brief: the short paragraph on what a fork handles, its current goal and where it stands. It was made for the Brief work (see the note "Fork Brief for new forks" in the Chat Explorer notes).

It calls the `claude` command the way the runner's `complete` does, with no tools, and from a temporary folder. It also passes `--setting-sources project --strict-mcp-config --no-session-persistence`, so your own hooks and plugins don't load, no MCP server starts, and no session transcript is saved. The login still works. The calls use your Claude usage.

## What you supply

The conversation is not in the repository, because the one it was written for is private. Put your own in `data/conversation.json` (this folder is ignored by git):

```json
[
  { "id": "abc", "role": "user", "text": "…" },
  { "id": "def", "role": "assistant", "text": "…" }
]
```

`CHECKPOINTS` in `run.py` holds the indexes of the assistant messages at which Briefs are written from scratch. Change them to fit your data. Variant E uses turn 21 and the saved turn-20 Brief of variant A, so it needs variant A to have run first.

## Variants

|     | What it does                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------ |
| A   | Updates the Brief after every turn, from the current Brief and the new messages. It may answer `KEEP`. |
| B   | Writes a Brief from only the last 20 messages (at most 30k characters).                                |
| C   | As B, with a stronger model (default `sonnet`).                                                        |
| D   | As B, with thinking turned off (`CLAUDE_CODE_DISABLE_THINKING=1`).                                     |
| E   | One incremental update, run twice with thinking on and twice off.                                      |

Round 2 uses revised rules (`RULES_V2`): start with what the conversation handles, keep standing rules and decisions, and tell what a request only asked for from what happened.

|     | What it does                                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------- |
| B2  | As B, with the revised rules.                                                                                     |
| C2  | As C, with the revised rules.                                                                                     |
| F   | The previous Brief plus the last 20 messages, with the revised rules, every `--f-every` turns and at checkpoints. |

Round 3 adds `RULES_V3`: at most 1,000 characters, dropping the least important part first, and what the messages show as approved, merged, answered or decided is no longer waiting.

|     | What it does                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F2  | As F, with `RULES_V3` and the model of `--f-model` (default `--small`).                                                                                                                                 |
| G   | Diagnosis of the output tokens. One update run four times in stream-json mode with different thinking settings. It saves the kinds and sizes of the blocks, `num_turns` and `modelUsage`, not the text. |

## Run

```sh
cd scripts/brief-test
python3 -I run.py --only B,C,D
python3 -I run.py --only B2,C2,F   # round 2: about 21 calls with the default --f-every 4 on 100 messages
python3 -I run.py --only F2,G --f-model sonnet   # round 3: 13 calls of F2, and 4 of G
```

Other options: `--only A --resume` continues variant A after the last turn file, `--small haiku --large sonnet` sets the models, and `--f-every` sets how often F rewrites its Brief. Without `--only`, variants A to D run, and A starts again from turn 1.

The Briefs are written to `out/` (ignored by git), and the time and tokens of every call to `out/log.jsonl`. Scoring is by hand: write the facts a reader must find at each checkpoint before you look at any output, then check each Brief against them.
