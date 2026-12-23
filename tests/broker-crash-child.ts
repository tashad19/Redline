// Child process used by the broker tests: it runs the broker pipeline and kills itself (SIGKILL, no cleanup) at a chosen point.
import { RepairBroker, type BrokerConfig, type BrokerCrashPoint } from "../src/repair/broker.ts";
import { ensureNativeHelper } from "../src/repair/winnative.ts";

type Spec = {
  config: Omit<BrokerConfig, "helper" | "hooks">;
  mode: "init" | "resume";
  framesBase64: string[];
  crashAt?: BrokerCrashPoint;
  /** Kill the process after the temp journal file is durable but before it is published, on the n-th append after init. */
  appendCrashAt?: number;
  apply: boolean;
  verify: boolean;
};

const spec = JSON.parse(process.argv[2] as string) as Spec;
const helper = ensureNativeHelper();
const kill = (): never => {
  process.kill(process.pid, "SIGKILL");
  return undefined as never;
};
const config: BrokerConfig = { ...spec.config, helper, hooks: { at: (point) => { if (point === spec.crashAt) kill(); } } };
const broker = spec.mode === "init" ? RepairBroker.init(config) : RepairBroker.resume(config);
if (spec.appendCrashAt !== undefined) {
  let seen = 0;
  broker.journal.beforePublish = () => {
    if (seen === spec.appendCrashAt) kill();
    seen += 1;
  };
}
const decisions = spec.framesBase64.map((frame) => broker.receive(Buffer.from(frame, "base64")));
const applied = spec.apply ? broker.apply() : null;
const verified = spec.verify ? broker.verify() : null;
process.stdout.write(JSON.stringify({ decisions, applied, verified }));
broker.close();
