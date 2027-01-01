// Generated Bend CLI policy module (packages/cli/b2r/kernel.bend -> kernel.mjs).
declare const cliPolicy: {
  readonly bindSource: (hasFlag: number, hasEnv: number) => number;
  readonly portValid: (port: number) => number;
  readonly shouldWarnKeyless: (hasKey: number, isLoopback: number) => number;
  readonly roomIndexDefault: (hasDisableEnv: number, hasCors: number) => number;
};

export default cliPolicy;
