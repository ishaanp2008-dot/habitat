import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ErrorCode } from '../../src/contracts/errors.ts';
import { SUBMIT_ANSWER, TOOLS } from '../../src/contracts/tools.ts';
import type { Command } from '../../src/cli/command.ts';
import { run } from '../../src/cli/main.ts';
import { commands, findCommand } from '../../src/cli/registry.ts';
import { memoryIo } from '../../src/cli/testing.ts';
import {
  DOC_FILES,
  fences,
  inlineCode,
  readRepoFile,
  repoRoot,
  withoutFences,
} from './markdown.ts';

// Everything the documents point at must exist: a command and its flags in the command registry
// and its help, a path on disk, a function in the file named for it or linked from its name, a
// route, a tool, an error code, an environment variable, and a link target with the heading its
// anchor names, in this document or another.

const docs = DOC_FILES.map((path) => ({ path, text: readRepoFile(path) }));

const shellLanguages = new Set(['sh', 'bash', 'shell', 'console']);

// The code a reader could type or look up: inline spans, and the lines of shell blocks with
// continuation lines joined. Output blocks (`text`, `json`) are quotations, not references.
function codeLines(text: string): string[] {
  const shell = fences(text)
    .filter((fence) => shellLanguages.has(fence.lang))
    .flatMap((fence) => fence.text.replace(/\\\n\s*/g, ' ').split('\n'));
  return [...inlineCode(text), ...shell].map((line) => line.trim()).filter((line) => line !== '');
}

const allCode = docs.flatMap((doc) => codeLines(doc.text).map((line) => ({ doc: doc.path, line })));

const invocation = /(?:npm run habitat --|node src\/cli\/main\.ts|(?<![\w/.-])habitat)\s+(\S.*)$/;

// The arguments of a `habitat` command line, up to a shell operator.
function habitatArgs(line: string): string[] | undefined {
  const rest = invocation.exec(line)?.[1];
  if (rest === undefined) {
    return undefined;
  }
  const args: string[] = [];
  for (const word of rest.split(/\s+/)) {
    if (/^(?:\||\|\||&&|;|>|>>|2>)$/.test(word)) {
      break;
    }
    args.push(word);
  }
  return args;
}

const isWord = (text: string | undefined): text is string =>
  text !== undefined && /^[a-z][a-z-]*$/.test(text);

// The subcommands a command's usage names: `habitat bench <tasks|run|report>` and
// `habitat snapshot build`.
function subcommandsOf(command: Command): Set<string> {
  const names = new Set<string>();
  const alternatives = new RegExp(`habitat ${command.name} <([a-z|]+\\|[a-z|]+)>`, 'g');
  for (const match of command.usage.matchAll(alternatives)) {
    for (const name of (match[1] ?? '').split('|')) {
      names.add(name);
    }
  }
  for (const match of command.usage.matchAll(
    new RegExp(`habitat ${command.name} ([a-z]+)\\b`, 'g'),
  )) {
    names.add(match[1] ?? '');
  }
  return names;
}

async function helpOf(args: readonly string[]): Promise<{ code: number; text: string }> {
  const io = memoryIo(repoRoot, {});
  const code = await run([...args, '--help'], io);
  return { code, text: io.out() };
}

const rootFiles = new Set([
  'README.md',
  'DESIGN.md',
  'NOTICE',
  'LICENSE',
  'Dockerfile',
  'compose.yaml',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'eslint.config.js',
  'vitest.config.ts',
  '.env.example',
]);
const pathPattern = /^(?:src|test|docs|bench|scripts|docker|corpus|\.github)\/\S+$/;

// A word of code as a repository path, or undefined when it is not one.
function asPath(word: string): string | undefined {
  const bare = word.replace(/^[('"]+/, '').replace(/[)'".,;:]+$/, '');
  return pathPattern.test(bare) || rootFiles.has(bare) ? bare : undefined;
}

// A path with a placeholder or a glob is checked up to its last fixed folder.
function pathExists(path: string): boolean {
  const wild = path.search(/[<*]/);
  const fixed = wild === -1 ? path : dirname(`${path.slice(0, wild)}x`);
  return existsSync(join(repoRoot, fixed));
}

function sourceText(): string {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        parts.push(readFileSync(path, 'utf8'));
      }
    }
  };
  walk(join(repoRoot, 'src'));
  return parts.join('\n');
}

function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}

/** The chart of the committed run, which the README shows. */
const CHART = 'docs/img/benchmark.svg';

/** The document that lists every command, route and tool. */
const REFERENCE = 'docs/REFERENCE.md';

// A link target as a path from the repository root: a target is relative to its own document.
function repoPath(doc: string, target: string): string {
  return posix.normalize(posix.join(posix.dirname(doc), target));
}

// The links of a document whose text is in code marks, each with the file it points at.
function codeLinks(doc: { path: string; text: string }): { text: string; path: string }[] {
  return [...withoutFences(doc.text).matchAll(/\[`([^`\]\n]+)`\]\(([^)\s#]+)\)/g)]
    .filter((match) => !/^[a-z]+:/.test(match[2] ?? ''))
    .map((match) => ({ text: match[1] ?? '', path: repoPath(doc.path, match[2] ?? '') }));
}

describe('commands the documents mention', () => {
  const invocations = allCode.flatMap(({ doc, line }) => {
    const args = habitatArgs(line);
    return args === undefined || args[0]?.startsWith('<') === true ? [] : [{ doc, line, args }];
  });

  it('are found in the documents at all', () => {
    expect(invocations.length).toBeGreaterThan(20);
  });

  it('are registered, with the subcommands and flags their help lists', async () => {
    for (const { doc, line, args } of invocations) {
      const [name = '', second, third] = args;
      const where = `${doc}: \`${line}\``;
      if (name === '--version' || name === '--help') {
        continue;
      }
      if (name === 'help') {
        expect(second === undefined || findCommand(second) !== undefined, where).toBe(true);
        continue;
      }
      const command = findCommand(name);
      expect(command, `${where} names no registered command`).toBeDefined();
      if (command === undefined) {
        continue;
      }
      const subcommands = subcommandsOf(command);
      const sub = isWord(second) ? second : undefined;
      if (sub !== undefined) {
        expect(subcommands, `${where}: ${name} has no subcommand ${sub}`).toContain(sub);
        expect(isWord(third), `${where}: an argument after ${sub} that is not a flag`).toBe(false);
      }
      const help = await helpOf(sub === undefined ? [name] : [name, sub]);
      expect(help.code, `${where}: --help failed`).toBe(0);
      const known = `${command.usage}\n${help.text}`;
      for (const arg of args) {
        const flag = /^(--[a-z][a-z-]*)(?:=.*)?$/.exec(arg)?.[1];
        if (flag !== undefined && flag !== '--help') {
          const listed = new RegExp(`(?<![\\w-])${flag}(?![\\w-])`).test(known);
          expect(listed, `${where}: ${flag} is not in the help of habitat ${name}`).toBe(true);
        }
      }
    }
  });

  it('cover every registered command', () => {
    const mentioned = new Set(
      invocations.filter(({ doc }) => doc === REFERENCE).map(({ args }) => args[0]),
    );
    for (const command of commands) {
      expect(mentioned, `${REFERENCE} does not list habitat ${command.name}`).toContain(
        command.name,
      );
    }
  });

  it('use only npm scripts that package.json defines', () => {
    const scripts = (
      JSON.parse(readRepoFile('package.json')) as { scripts: Record<string, string> }
    ).scripts;
    for (const { doc, line } of allCode) {
      for (const match of line.matchAll(/\bnpm run ([a-z][a-z:-]*)/g)) {
        expect(Object.keys(scripts), `${doc}: \`${line}\``).toContain(match[1]);
      }
    }
  });

  it('name docker compose only while compose.yaml exists', () => {
    const uses = allCode.filter(({ line }) => line.includes('docker compose'));
    expect(uses.length === 0 || existsSync(join(repoRoot, 'compose.yaml'))).toBe(true);
  });
});

describe('paths the documents mention', () => {
  it('exist in the repository', () => {
    const paths = allCode.flatMap(({ doc, line }) =>
      line.split(/\s+/).flatMap((word) => {
        const path = asPath(word);
        return path === undefined ? [] : [{ doc, path }];
      }),
    );
    expect(paths.length).toBeGreaterThan(50);
    for (const { doc, path } of paths) {
      expect(pathExists(path), `${doc} mentions ${path}, which does not exist`).toBe(true);
    }
  });

  it('hold the function or type a document says is in them', () => {
    // Two forms: `name` in `path`, and a name in code marks that links to its file.
    const said = docs.flatMap((doc) =>
      [
        ...withoutFences(doc.text).matchAll(
          /`([A-Za-z_]\w*)`\s+(?:in|from)\s+`((?:src|test|scripts|docker)\/[^`\s]+)`/g,
        ),
      ].map((match) => ({ doc: doc.path, name: match[1] ?? '', path: match[2] ?? '' })),
    );
    const linked = docs.flatMap((doc) =>
      codeLinks(doc).flatMap(({ text, path }) =>
        /^[A-Za-z_]\w*$/.test(text) ? [{ doc: doc.path, name: text, path }] : [],
      ),
    );
    expect(said.length).toBeGreaterThan(20);
    expect(linked.length).toBeGreaterThan(15);
    for (const { doc, name, path } of [...said, ...linked]) {
      expect(existsSync(join(repoRoot, path)), `${doc}: ${path} does not exist`).toBe(true);
      const found = new RegExp(`\\b${name}\\b`).test(readRepoFile(path));
      expect(found, `${doc} says ${name} is in ${path}, and it is not`).toBe(true);
    }
  });

  it('are named by a link whose text is a file name or a path', () => {
    const named = docs.flatMap((doc) =>
      codeLinks(doc).flatMap(({ text, path }) =>
        /^[A-Za-z_]\w*$/.test(text) ? [] : [{ doc: doc.path, text, path }],
      ),
    );
    expect(named.length).toBeGreaterThan(10);
    for (const { doc, text, path } of named) {
      const names = [path, basename(path)];
      expect(names, `${doc} links ${text} to ${path}`).toContain(text);
    }
  });

  it('are reachable through every relative link, and every anchor is a heading', () => {
    const headingsOf = (text: string): Set<string> =>
      new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((match) => slug(match[1] ?? '')));
    let anchors = 0;
    for (const doc of docs) {
      for (const match of withoutFences(doc.text).matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = match[1] ?? '';
        if (/^[a-z]+:/.test(target)) {
          continue;
        }
        const [file = '', anchor] = target.split('#');
        const path = file === '' ? doc.path : repoPath(doc.path, file);
        expect(existsSync(join(repoRoot, path)), `${doc.path} links to ${target}`).toBe(true);
        // An anchor is checked in the document it points into, this one or another.
        if (anchor !== undefined) {
          expect(path.endsWith('.md'), `${doc.path} links to ${target}`).toBe(true);
          expect(headingsOf(readRepoFile(path)), `${doc.path} links to ${target}`).toContain(
            anchor,
          );
          anchors += 1;
        }
      }
    }
    expect(anchors).toBeGreaterThan(8);
  });

  it('are linked from the README, each of the other documents and the chart', () => {
    const targets = new Set(
      [...readRepoFile('README.md').matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)].map(
        (match) => match[1],
      ),
    );
    for (const path of [...DOC_FILES.filter((file) => file !== 'README.md'), CHART]) {
      expect(targets, `the README does not link to ${path}`).toContain(path);
    }
  });
});

describe('names the documents mention', () => {
  const spans = docs.flatMap((doc) =>
    inlineCode(doc.text).map((span) => ({ doc: doc.path, span })),
  );

  it('are routes the server serves', () => {
    const serve = findCommand('serve');
    const served = new Set(serve?.usage.match(/\/(?:v1\/[a-z]+|healthz|mcp)\b/g) ?? []);
    expect(served.size).toBe(7);
    const routes = spans.flatMap(({ doc, span }) => {
      const route = /^(?:GET |POST )?(\/(?:v1\/[a-z]+|healthz|mcp))(?:\?.*)?$/.exec(span)?.[1];
      return route === undefined ? [] : [{ doc, route }];
    });
    expect(routes.length).toBeGreaterThan(5);
    for (const { doc, route } of routes) {
      expect(served, `${doc} mentions ${route}`).toContain(route);
    }
    // The reference lists every route there is.
    const listed = new Set(routes.filter(({ doc }) => doc === REFERENCE).map(({ route }) => route));
    expect(listed).toEqual(served);
  });

  it('are tools the MCP server lists', () => {
    const tools = new Set<string>([...TOOLS.map((tool) => tool.name), SUBMIT_ANSWER.name]);
    const named = spans.filter(({ span }) => /^(?:habitat_[a-z_]+|submit_answer)$/.test(span));
    expect(named.length).toBeGreaterThan(5);
    for (const { doc, span } of named) {
      expect(tools, `${doc} mentions ${span}`).toContain(span);
    }
    const reference = new Set(inlineCode(readRepoFile(REFERENCE)));
    for (const tool of TOOLS) {
      expect(reference, `${REFERENCE} does not list ${tool.name}`).toContain(tool.name);
    }
  });

  it('are error codes the contracts define', () => {
    const codes = new Set<string>(Object.keys(ErrorCode));
    const named = spans.filter(({ span }) => /^E_[A-Z_]+$/.test(span));
    expect(named.length).toBeGreaterThan(3);
    for (const { doc, span } of named) {
      expect(codes, `${doc} mentions ${span}`).toContain(span);
    }
  });

  it('are environment variables the code reads', () => {
    const source = `${sourceText()}\n${readRepoFile('.env.example')}`;
    const named = spans.filter(({ span }) => /^(?:HABITAT_[A-Z_]+|ANTHROPIC_API_KEY)$/.test(span));
    expect(named.length).toBeGreaterThan(3);
    for (const { doc, span } of named) {
      expect(source.includes(span), `${doc} mentions ${span}, which nothing reads`).toBe(true);
    }
  });
});
