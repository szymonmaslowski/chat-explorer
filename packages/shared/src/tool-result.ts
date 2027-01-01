import { cappedText } from './factory.js';

// What a tool call returned, as text: as it came when it is text, the text of its blocks when it
// is blocks, as the engine's stream gives a result, with nothing for blocks such as an image. The
// terminal's hook gets the tool's own response instead, an object for most tools: a command's
// output, a file's content, nothing for an image, or the object itself as JSON otherwise.
export function toolResultText(response: unknown): string {
  if (typeof response === 'string') return response;
  if (Array.isArray(response)) {
    const texts = response.flatMap((part: { type?: string; text?: string } | null) =>
      part?.type === 'text' && part.text ? [part.text] : [],
    );
    return texts.join('\n');
  }
  if (response === null || response === undefined) return '';
  if (typeof response !== 'object') return String(response);
  const fields = response as {
    stdout?: unknown;
    stderr?: unknown;
    type?: unknown;
    content?: unknown;
    file?: { content?: unknown; base64?: unknown };
  };
  // An image's data would only show as noise, and could be megabytes to serialise.
  if (fields.type === 'image' || fields.file?.base64 !== undefined) return '';
  if (typeof fields.stdout === 'string' || typeof fields.stderr === 'string') {
    return [fields.stdout, fields.stderr]
      .filter((text): text is string => typeof text === 'string' && text !== '')
      .join('\n');
  }
  if (typeof fields.file?.content === 'string') return fields.file.content;
  if (fields.content !== undefined) return toolResultText(fields.content);
  return JSON.stringify(response, null, 2);
}

// Credentials a command's output can show, as `ps` shows a command line, each kept to its kind
// with the secret replaced. Only these are masked: an authorization header's bearer token, and
// tokens that name themselves by their prefix.
const secrets = [
  /(authorization:\s*bearer\s+)[^\s"'`]+/gi,
  /(sk-ant-|gh[pos]_|github_pat_)[A-Za-z0-9_-]{8,}/g,
];
const redactedMark = '[redacted]';

export function redactSecrets(text: string) {
  return secrets.reduce((redacted, secret) => redacted.replace(secret, `$1${redactedMark}`), text);
}

// A tool call's result as a conversation step keeps it, the same from the runner and the
// terminal's hook: its secrets masked, then cut to its start and end. Masking comes first, so a cut
// never leaves part of a secret behind it.
export const keptToolResult = (text: string) => cappedText(redactSecrets(text)).text;
