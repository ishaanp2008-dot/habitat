import { ok } from '../core/result.ts';
import { mcpCommand } from './command.ts';
import { fakeService } from './testing.ts';

// The process the stdio tests spawn: `habitat mcp` over the fake service. Every search also calls
// console.log, the commonest way a stray line reaches stdout, so the tests can check that it lands
// on stderr instead.

const { service } = fakeService();
const command = mcpCommand({
  openService: () =>
    ok({
      ...service,
      search: (input) => {
        console.log('fake search called');
        return service.search(input);
      },
    }),
});
process.exitCode = await command.run(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});
