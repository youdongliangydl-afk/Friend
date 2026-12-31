import { parseArgs } from 'node:util';

export const usage = `Usage: friend [--cwd <path>] [--session <id>] [--read-only | --no-tools] [--plugin <path>]
       friend exec [-p] [--json] [--read-only | --no-tools] [--cwd <path>]
                   [--session <id>] [--extension <id>] [--plugin <path>] [-- <prompt>]
       friend [git | extensions | parallel] --help

Start an interactive Work session or use exec (also run, -p or --print) for one turn.
With no prompt, exec reads a UTF-8 prompt from redirected stdin until EOF.
Set FRIEND_BASE_URL, FRIEND_MODEL and FRIEND_API_KEY in the terminal.
Resume with the original project, tool scope, model and endpoint. Type /exit to leave.
--no-tools accepts only a prompt. --read-only limits tools to project reads.
Exit codes: 0 completed, 1 failed, 2 usage, 3 needs user input, 130 interrupted.
`;

export type Scope = 'work' | 'read-only' | 'no-tools';
export const sessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function parseCli(args: string[]) {
  const command = args[0];
  const explicitExec = command === 'exec' || command === 'run';
  const { values, positionals } = parseArgs({
    args: explicitExec ? args.slice(1) : args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      print: { type: 'boolean', short: 'p' },
      json: { type: 'boolean' },
      'read-only': { type: 'boolean' },
      'no-tools': { type: 'boolean' },
      cwd: { type: 'string' },
      session: { type: 'string' },
      extension: { type: 'string' },
      plugin: { type: 'string', multiple: true },
    },
  });
  if (values.session !== undefined && !sessionPattern.test(values.session)) throw Error('Invalid session ID.');
  if (values.cwd === '') throw Error('--cwd requires a nonempty directory.');
  if (values['read-only'] && values['no-tools']) throw Error('Choose --read-only or --no-tools.');
  if (values.extension === '') throw Error('--extension requires an ID.');
  const scope: Scope = values['no-tools'] ? 'no-tools' : values['read-only'] ? 'read-only' : 'work';
  if (scope === 'no-tools' && (values.extension || values.plugin?.length))
    throw Error('--no-tools requires an explicit prompt without extensions or plugins.');
  const oneShot = explicitExec || values.print === true || values.json === true || !process.stdin.isTTY;
  if (!oneShot && (positionals.length || values.extension))
    throw Error('Use friend exec to pass a prompt or extension on the command line.');
  if (oneShot && !values.help && !values.version && process.stdin.isTTY && !positionals.length && !values.extension)
    throw Error('Provide a prompt or pipe it to stdin.');
  return { oneShot, positionals, scope, values };
}
