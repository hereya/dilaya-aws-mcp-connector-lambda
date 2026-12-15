import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";

// The apps' LLM gateway on Bedrock EU (lib/stack/app-llm-bedrock.ts): on an EU pod the CONNECTOR role
// always gains two bedrock:InvokeModel statements on the Haiku eu. profile and its foundation models;
// appLlmProvider=openai only adds the rollback env var.
const PROJECT_ENV = { registryTableName: "registry", dataApiUrl: "https://data.example" };

let root: string;
const saved = { ...process.env };
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-appllm-"));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
});
afterAll(() => {
  process.env = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

function synth(env: Record<string, string>): Template {
  process.env = { ...saved, hereyaProjectRootDir: root, oauthServerUrl: "https://example.eu/oauth/connect", hereyaProjectEnv: JSON.stringify(PROJECT_ENV) };
  delete process.env.appLlmProvider;
  delete process.env.devAgentWorker;
  delete process.env.devAgentBedrockOrgs;
  Object.assign(process.env, env);
  const stack = new DilayaConnectorLambdaStack(new cdk.App(), "AppLlmStack", { env: { account: "123456789012", region: "eu-west-1" } });
  return Template.fromStack(stack);
}

const fns = (t: Template): any[] => Object.values(t.findResources("AWS::Lambda::Function"));
const statements = (t: Template): any[] => (Object.values(t.findResources("AWS::IAM::Policy")) as any[]).flatMap((p) => p.Properties.PolicyDocument.Statement);
/** The apps' LLM statements only: the embeddings' own one is test/embeddings-bedrock.test.ts. */
const bedrock = (t: Template): any[] => statements(t).filter((s) => JSON.stringify(s.Action).includes("bedrock:") && !JSON.stringify(s.Resource).includes("titan-embed"));
const withEnv = (t: Template): any[] => fns(t).filter((f) => f.Properties.Environment?.Variables?.APP_LLM_PROVIDER !== undefined);

describe("apps' LLM on Bedrock EU", () => {
  it("EU pod, by default: InvokeModel on the Haiku eu. profile and its models (only via the profile), no env var", () => {
    const t = synth({});
    expect(withEnv(t)).toHaveLength(0);
    const s = bedrock(t);
    expect(s).toHaveLength(2);
    const profile = "arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-haiku-5-5";
    expect(s[0]).toMatchObject({ Action: "bedrock:InvokeModel", Resource: profile });
    expect(s[0].Condition).toBeUndefined();
    expect(s[1].Resource).toHaveLength(6);
    expect((s[1].Resource as string[]).every((r) => /^arn:aws:bedrock:eu-[a-z]+-\d::foundation-model\/anthropic\.claude-haiku-5-5$/.test(r))).toBe(true);
    expect(s[1].Condition).toEqual({ StringLike: { "bedrock:InferenceProfileArn": [profile] } });
    expect(synth({ appLlmProvider: "bedrock" }).toJSON()).toEqual(t.toJSON());
  });

  it("appLlmProvider=openai: ONE function (the connector) gets APP_LLM_PROVIDER=openai — the rollback", () => {
    const t = synth({ appLlmProvider: "openai" });
    const f = withEnv(t);
    expect(f).toHaveLength(1);
    expect(f[0].Properties.Environment.Variables.APP_LLM_PROVIDER).toBe("openai");
  });

  it("refuses any other value", () => {
    for (const bad of ["gpt", "OpenAI", "*"]) expect(() => synth({ appLlmProvider: bad })).toThrow(/appLlmProvider/);
  });
});
