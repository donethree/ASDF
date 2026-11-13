#!/usr/bin/env node
const args = process.argv.slice(2);
try {
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    console.log('ASDF\n  node asdf.js --init     Guided local setup (run manually)\n  node asdf.js --sessions Select and hand off an exact recorded native session\n  node asdf.js engine --help  Deterministic work engine and exact JSON schemas\n  node asdf.js controller --help  Start and run work; every reply names the next command\n  node asdf.js <command>  Existing JSON CLI commands\nRequires Node.js 22.18 or later. Setup never contacts ADO or signs in.');
  } else if (args.includes('--sessions')) {
    if (args.length !== 1) throw new Error('--sessions cannot be combined with other arguments');
    const { runSessionPicker } = await import('./scripts/lib/sessionResume.ts');
    const { result, exitCode } = await runSessionPicker();
    console.log(JSON.stringify(result));
    process.exitCode = exitCode;
  } else if (args.includes('--init')) {
    if (args.length !== 1) throw new Error('--init cannot be combined with other arguments');
    const { runSetup } = await import('./scripts/lib/setup.ts');
    const { createTerminalIO } = await import('./scripts/lib/setupPrompt.ts');
    const result = await runSetup(createTerminalIO(process.stdin, process.stdout));
    process.exitCode = result.status === 'saved' ? 0 : 130;
  } else {
    if (args[0] === 'controller') {
      const { runControllerCli } = await import('./scripts/lib/controller.ts');
      const result = await runControllerCli(args.slice(1));
      console.log(result.output);
      process.exitCode = result.exitCode;
    } else {
      const { runCli } = await import('./scripts/lib/cli.ts');
      const result = runCli(args);
      console.log(result.output);
      process.exitCode = result.exitCode;
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
