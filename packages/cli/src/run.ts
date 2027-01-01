/**
 * Thin orchestrator for `bin/ethercalc`. Ties parse -> map -> launch together
 * behind injectable IO/launcher callbacks so tests can stub them cleanly.
 */
import { parseFlags, CliError } from './parse.ts';
import { buildLaunchPlan } from './map.ts';
import type { InheritedEnv, LaunchPlan } from './map.ts';
import { HELP_TEXT } from './help.ts';

/**
 * Dependencies injected into `main()`. Explicit so tests can stub stdout/
 * stderr/launch without touching the real process. `launch` returns the exit
 * code (synchronously or via Promise).
 */
export interface MainDeps {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  env?: InheritedEnv;
  launch: (plan: LaunchPlan) => number | Promise<number>;
}

/**
 * Execute the CLI entrypoint.
 *
 * Behavior:
 *   - `--help` / `-h`:       print help to stdout, return 0.
 *   - Parse / config error:  print to stderr, return 2 (conventional EX_USAGE).
 *   - Otherwise:             map to launch plan, forward warnings to stderr,
 *                            launch standalone `workerd`, and return its exit code.
 */
export async function main(argv: readonly string[], deps: MainDeps): Promise<number> {
  let plan: LaunchPlan;
  try {
    const flags = parseFlags(argv);
    if (flags.help) {
      deps.stdout(`${HELP_TEXT}\n`);
      return 0;
    }
    plan = buildLaunchPlan(flags, deps.env);
  } catch (err) {
    if (err instanceof CliError) {
      deps.stderr(`ethercalc: ${err.message}\nRun 'ethercalc --help' for usage.\n`);
      return 2;
    }
    throw err;
  }
  for (const w of plan.warnings) {
    deps.stderr(`${w}\n`);
  }
  return await deps.launch(plan);
}
