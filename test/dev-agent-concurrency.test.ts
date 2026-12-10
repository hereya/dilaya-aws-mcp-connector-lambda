import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";
import { devAgentWorkerConcurrency } from "../lib/stack/dev-agent-concurrency";

// devAgentWorkerConcurrency (lib/stack/dev-agent-concurrency.ts): the worker's
// event source mapping maxConcurrency — default 50, an integer in 2..1000.
const PROJECT_ENV = { registryTableName: "registry", dataApiUrl: "https://data.example" };

let root: string;
const saved = { ...process.env };
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-devagent-conc-"));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
});
afterAll(() => {
  process.env = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

function synth(env: Record<string, string>): Template {
  process.env = {
    ...saved,
    hereyaProjectRootDir: root,
    oauthServerUrl: "https://example.eu/oauth/connect",
    hereyaProjectEnv: JSON.stringify(PROJECT_ENV),
  };
  delete process.env.devAgentWorker;
  delete process.env.devAgentWorkerConcurrency;
  Object.assign(process.env, env);
  const stack = new DilayaConnectorLambdaStack(new cdk.App(), "DevAgentConcStack", {
    env: { account: "123456789012", region: "eu-west-1" },
  });
  return Template.fromStack(stack);
}

const mappingConcurrency = (t: Template): number[] =>
  Object.entries(t.findResources("AWS::Lambda::EventSourceMapping")).filter(([id]) => !id.startsWith("MailFunction")).map(([, m]) => m).map(
    (m: any) => m.Properties.ScalingConfig.MaximumConcurrency
  );

describe("devAgentWorkerConcurrency, parsing", () => {
  it.each([
    [undefined, 50],
    ["", 50],
    ["   ", 50],
    ["2", 2],
    [" 75 ", 75],
    ["1000", 1000],
  ])("%p → %p", (raw, expected) => {
    expect(devAgentWorkerConcurrency(raw === undefined ? {} : { devAgentWorkerConcurrency: raw })).toBe(expected);
  });

  it.each(["0", "1", "1001", "-5", "50.5", "5e1", "0x32", "fifty", "50,"])("refuses %p", (raw) => {
    expect(() => devAgentWorkerConcurrency({ devAgentWorkerConcurrency: raw })).toThrow(
      /devAgentWorkerConcurrency must be an integer from 2 to 1000/
    );
  });
});

describe("devAgentWorkerConcurrency, synth", () => {
  it("defaults the mapping to 50", () => {
    expect(mappingConcurrency(synth({ devAgentWorker: "true" }))).toEqual([50]);
  });

  it("sets the mapping to the given figure, and changes nothing else", () => {
    const base = synth({ devAgentWorker: "true" }).toJSON();
    const t = synth({ devAgentWorker: "true", devAgentWorkerConcurrency: "120" });
    expect(mappingConcurrency(t)).toEqual([120]);
    const json = t.toJSON();
    for (const [id, m] of Object.entries(json.Resources) as [string, any][]) {
      if (m.Type === "AWS::Lambda::EventSourceMapping" && !id.startsWith("MailFunction")) m.Properties.ScalingConfig.MaximumConcurrency = 50;
      json.Resources[id] = m;
    }
    expect(json).toEqual(base);
  });

  it("gives the worker no reserved concurrency", () => {
    const t = synth({ devAgentWorker: "true", devAgentWorkerConcurrency: "200" });
    const worker = Object.values(t.findResources("AWS::Lambda::Function")).find(
      (f: any) => f.Properties.Handler === "dev-agent-handler.handler"
    ) as any;
    expect(worker.Properties.ReservedConcurrentExecutions).toBeUndefined();
  });

  it("refuses a bad figure at synth when the worker is on", () => {
    expect(() => synth({ devAgentWorker: "true", devAgentWorkerConcurrency: "1" })).toThrow(/devAgentWorkerConcurrency/);
  });

  it("is ignored with the worker off: byte-identical template", () => {
    expect(synth({ devAgentWorkerConcurrency: "1" }).toJSON()).toEqual(synth({}).toJSON());
  });
});
