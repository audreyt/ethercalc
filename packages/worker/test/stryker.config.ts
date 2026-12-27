import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";
import nodeConfig from "../vitest.node.config.ts";
import { orderMutationTests } from "./mutation-order.ts";

class ContractFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    // Stryker reuses this runner and sets related afresh for each mutant.
    return orderMutationTests(files, this.ctx.config.related);
  }
}

export default {
  ...nodeConfig,
  test: {
    ...nodeConfig.test,
    sequence: { ...nodeConfig.test?.sequence, sequencer: ContractFirstSequencer },
  },
};
