import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";

// The apps' LLM gateway on Bedrock EU (lib/stack/app-llm-bedrock.ts): inert when the list is
// absent; when set, the CONNECTOR function gains the env var and two bedrock:InvokeModel
// statements on the Haiku eu. profile and its foundation models — nothing else.
const PROJECT_ENV = { registryTableName: "registry", dataApiUrl: "https://data.example" };
const ORG_A = "00000000-0000-4000-8000-00000000000a";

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

function synth(env: Record<string, string>, region = "eu-west-1"): Template {
  process.env = { ...saved, hereyaProjectRootDir: root, oauthServerUrl: "https://example.eu/oauth/connect", hereyaProjectEnv: JSON.stringify(PROJECT_ENV) };
  delete process.env.appLlmBedrockOrgs;
  delete process.env.devAgentWorker;
  delete process.env.devAgentBedrockOrgs;
  Object.assign(process.env, env);
  const stack = new DilayaConnectorLambdaStack(new cdk.App(), "AppLlmStack", { env: { account: "123456789012", region } });
  return Template.fromStack(stack);
}

const fns = (t: Template): any[] => Object.values(t.findResources("AWS::Lambda::Function"));
const statements = (t: Template): any[] => (Object.values(t.findResources("AWS::IAM::Policy")) as any[]).flatMap((p) => p.Properties.PolicyDocument.Statement);
const bedrock = (t: Template): any[] => statements(t).filter((s) => JSON.stringify(s.Action).includes("bedrock:"));
const withEnv = (t: Template): any[] => fns(t).filter((f) => f.Properties.Environment?.Variables?.APP_LLM_BEDROCK_ORGS !== undefined);

describe("apps' LLM on Bedrock EU", () => {
  it("absent or empty → template byte-identical, no bedrock statement, no env var", () => {
    const base = synth({}).toJSON();
    expect(synth({ appLlmBedrockOrgs: "" }).toJSON()).toEqual(base);
    expect(bedrock(synth({}))).toEqual([]);
    expect(JSON.stringify(base)).not.toContain("APP_LLM_BEDROCK_ORGS");
  });

  it("set → ONE function (the connector) carries the list; InvokeModel on the Haiku eu. profile and its models, only via the profile", () => {
    for (const value of [` ${ORG_A} `, "*"]) {
      const t = synth({ appLlmBedrockOrgs: value });
      const fs_ = withEnv(t);
      expect(fs_).toHaveLength(1);
      expect(fs_[0].Properties.Environment.Variables.APP_LLM_BEDROCK_ORGS).toBe(value.trim());
      const s = bedrock(t);
      expect(s).toHaveLength(2);
      const profile = "arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-haiku-5-5";
      expect(s[0]).toMatchObject({ Action: "bedrock:InvokeModel", Resource: profile });
      expect(s[0].Condition).toBeUndefined();
      expect(s[1].Action).toBe("bedrock:InvokeModel");
      expect(s[1].Resource).toHaveLength(6);
      expect((s[1].Resource as string[]).every((r) => /^arn:aws:bedrock:eu-[a-z]+-\d::foundation-model\/anthropic\.claude-haiku-5-5$/.test(r))).toBe(true);
      expect(s[1].Condition).toEqual({ StringLike: { "bedrock:InferenceProfileArn": [profile] } });
    }
  });

  it("refuses a malformed list", () => {
    for (const bad of ["all", "not-an-id", `${ORG_A},x*`]) {
      expect(() => synth({ appLlmBedrockOrgs: bad })).toThrow(/appLlmBedrockOrgs/);
    }
  });
});
