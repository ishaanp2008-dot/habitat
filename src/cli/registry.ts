import { benchCommand } from './bench.ts';
import type { Command } from './command.ts';
import { mcpStdioCommand, serveCommand } from './compose.ts';
import { demoCommand } from './demo.ts';
import { ingestCommand } from './ingest.ts';
import { measureCommand } from './measure.ts';
import { reportCommand } from './report.ts';
import { snapshotCommand } from './snapshot.ts';

/**
 * Every `habitat` command, in the order `habitat help` lists them. A new command is one module
 * exporting a `Command` and one entry here; names must be unique.
 */
export const commands: readonly Command[] = [
  demoCommand,
  ingestCommand,
  snapshotCommand,
  serveCommand,
  mcpStdioCommand,
  reportCommand,
  benchCommand,
  measureCommand,
];

/** The command called `name`, or undefined when there is none. */
export function findCommand(
  name: string,
  from: readonly Command[] = commands,
): Command | undefined {
  return from.find((command) => command.name === name);
}
