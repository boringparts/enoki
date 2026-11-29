import type { TestWorld } from "@enoki/api/testing";

export type CliJourneyMode = "source" | "packed";

export type CliJourneyResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type CliJourneyContext = {
  readonly mode: CliJourneyMode;
  readonly workDir: string;
  readonly world: Omit<TestWorld, "run">;
  readonly command: (
    args: readonly string[],
    env?: Readonly<Record<string, string>>,
  ) => Promise<CliJourneyResult>;
};

export type CliJourney = {
  readonly name: string;
  readonly modes: readonly CliJourneyMode[];
  run(context: CliJourneyContext): Promise<void>;
};
