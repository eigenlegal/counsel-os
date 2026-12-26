#!/usr/bin/env bun
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DAEMON_VERSION, startDaemon } from '@counsel-os/daemon';
import {
  applyRedlines,
  checkDocx,
  checkText,
  compareDocuments,
  compareOutputName,
  detectFormat,
  diffRounds,
  docxToMarkdown,
  extractRedlines,
  openDocx,
  redlineOutputName,
  renderReport,
} from '@counsel-os/documents';
import { CounselEngine } from '@counsel-os/engine';
import { runMcpStdio } from '@counsel-os/mcp-server';
import { openSecretStore } from '@counsel-os/platform';
import { createDirectDriver, FakeDriver, probeProviders } from '@counsel-os/providers';

function defaultWorkspaceDir(): string {
  return process.env['COUNSEL_OS_WORKSPACE'] ?? join(homedir(), 'Documents', 'Counsel OS');
}

function usage(): never {
  console.error(`counsel-os ${DAEMON_VERSION}

Usage:
  counsel-os serve [--workspace <dir>] [--port <n>] [--fake]
  counsel-os mcp [--workspace <dir>] [--allow-local-matters] [--read-only]
  counsel-os ask [--workspace <dir>] [--matter <id>] [--provider <vendor/model>] "<prompt>"
  counsel-os docket [--workspace <dir>] [--days <n>] [--json]
  counsel-os providers [--json]
  counsel-os docx read|extract|check|apply|compare|rounds ...
  counsel-os version`);
  process.exit(2);
}

export async function runCli(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      workspace: { type: 'string' },
      port: { type: 'string' },
      provider: { type: 'string' },
      matter: { type: 'string' },
      days: { type: 'string' },
      json: { type: 'boolean' },
      fake: { type: 'boolean' },
      'allow-local-matters': { type: 'boolean' },
      'read-only': { type: 'boolean' },
      out: { type: 'string' },
      author: { type: 'string' },
      track: { type: 'boolean' },
      ours: { type: 'string' },
      theirs: { type: 'string' },
      base: { type: 'string' },
    },
  });

  const [cmd, ...rest] = positionals;
  const workspaceRoot = resolve(values.workspace ?? defaultWorkspaceDir());

  if (cmd === 'version') {
    console.log(`counsel-os ${DAEMON_VERSION}`);
    return 0;
  }

  if (cmd === 'providers') {
    const reports = await probeProviders({ secrets: openSecretStore() });
    if (values.json) {
      console.log(JSON.stringify(reports, null, 2));
    } else {
      for (const r of reports) {
        const mark = r.configured ? '✓' : '○';
        console.log(`${mark} ${r.name.padEnd(28)} [${r.locality.padEnd(5)}] ${r.statusMessage}`);
      }
    }
    return 0;
  }

  if (cmd === 'docket') {
    const engine = new CounselEngine({ workspaceRoot });
    try {
      const days = values.days ? Number(values.days) : 60;
      const report = engine.docket(Number.isFinite(days) && days > 0 ? days : 60);
      if (values.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`Docket as of ${report.asOf} (${report.windowDays}-day window)`);
        console.log(`  Overdue:   ${report.overdue.length}`);
        console.log(`  Due soon:  ${report.dueSoon.length}`);
        console.log(`  Upcoming:  ${report.upcoming.length}`);
        console.log(`  Malformed: ${report.malformed.length}`);
      }
      return 0;
    } finally {
      engine.close();
    }
  }

  if (cmd === 'mcp') {
    const engine = new CounselEngine({ workspaceRoot });
    await runMcpStdio(engine, {
      allowLocalMatters: values['allow-local-matters'] === true,
      readOnly: values['read-only'] === true,
    });
    return 0;
  }

  if (cmd === 'serve') {
    const port = values.port ? Number(values.port) : 7431;
    const daemon = await startDaemon({
      workspaceRoot,
      port,
      writeStateFile: true,
      ...(values.fake ? { drivers: [new FakeDriver([{ text: 'Counsel OS daemon running in fake mode.' }])] } : {}),
    });
    console.log(`Counsel OS daemon ${DAEMON_VERSION} listening on ${daemon.url}`);
    console.log(`Workspace: ${daemon.engine.workspace.root}`);
    await new Promise<void>(resolveStop => {
      const shutdown = async () => {
        await daemon.stop();
        resolveStop();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });
    return 0;
  }

  if (cmd === 'ask') {
    const prompt = rest.join(' ').trim();
    if (!prompt) usage();
    const secrets = openSecretStore();
    const drivers = values.fake
      ? [new FakeDriver([{ text: 'Fake CLI answer.' }])]
      : values.provider
        ? [createDirectDriver(values.provider, { apiKey: secrets.get(values.provider.split('/')[0]!) ?? undefined })]
        : [];
    const engine = new CounselEngine({ workspaceRoot, drivers });
    try {
      const thread = engine.createThread({
        title: prompt.slice(0, 60),
        ...(values.matter ? { matterId: values.matter } : {}),
      });
      let exitCode = 0;
      for await (const ev of engine.runTurn({ threadId: thread.id, message: prompt, providerId: values.provider })) {
        if (ev.type === 'text') process.stdout.write(ev.text);
        else if (ev.type === 'error') {
          console.error(`\nError: ${ev.message}`);
          exitCode = 1;
        }
      }
      process.stdout.write('\n');
      return exitCode;
    } finally {
      engine.close();
    }
  }

  if (cmd === 'docx') {
    const [sub, file, second] = rest;
    if (sub === 'rounds') {
      if (!values.ours || !values.theirs) usage();
      const load = async (p: string) => openDocx(new Uint8Array(await Bun.file(p).arrayBuffer()));
      const data = diffRounds({
        ours: await load(values.ours),
        theirs: await load(values.theirs),
        base: values.base ? await load(values.base) : null,
        names: { ours: values.ours, theirs: values.theirs, base: values.base ?? null },
      });
      console.log(JSON.stringify(data, null, 2));
      return 0;
    }
    if (!file) usage();
    const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
    if (sub === 'read') {
      console.log(docxToMarkdown(openDocx(bytes), { changes: 'all', comments: true }).markdown);
      return 0;
    }
    if (sub === 'extract') {
      console.log(JSON.stringify(extractRedlines(openDocx(bytes), file), null, 2));
      return 0;
    }
    if (sub === 'check') {
      const fmt = detectFormat(file);
      const report = fmt === 'docx' ? checkDocx(openDocx(bytes), file) : checkText(new TextDecoder().decode(bytes), fmt, file);
      console.log(values.json ? JSON.stringify(report, null, 2) : renderReport(report));
      return 0;
    }
    if (sub === 'apply' && second) {
      const items = JSON.parse(await Bun.file(second).text());
      const pkg = openDocx(bytes);
      const result = applyRedlines(pkg, items, { track: values.track !== false, defaultAuthor: values.author ?? 'Counsel OS' });
      const out = values.out ?? redlineOutputName(file, new Date());
      await Bun.write(out, pkg.save());
      console.log(JSON.stringify({ output: out, applied: result.applied.length, skipped: result.skipped.length }, null, 2));
      return result.skipped.length > 0 ? 2 : 0;
    }
    if (sub === 'compare' && second) {
      const pkg = openDocx(bytes);
      const rev = openDocx(new Uint8Array(await Bun.file(second).arrayBuffer()));
      const result = compareDocuments(pkg, rev, { author: values.author ?? 'Counsel OS' });
      const out = values.out ?? compareOutputName(file, new Date());
      await Bun.write(out, pkg.save());
      console.log(JSON.stringify({ output: out, paragraphs: result.paragraphs }, null, 2));
      return 0;
    }
    usage();
  }

  usage();
}

if (import.meta.main) {
  process.exit(await runCli(Bun.argv.slice(2)));
}
