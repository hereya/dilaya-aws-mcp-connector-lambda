import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";

// Embeddings on Bedrock (lib/stack/embeddings-bedrock.ts): one statement on one model in the stack's
// own region and one env var, on the connector only, together or not at all.
const PROJECT_ENV = { registryTableName: "registry", dataApiUrl: "https://data.example" };
const VAR = "EMBEDDINGS_BEDROCK_REGION";

let root: string;
const saved = { ...process.env };
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-embeddings-"));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
});
afterAll(() => {
  process.env = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

function synth(region: string | undefined, env: Record<string, string> = {}): Template {
  process.env = { ...saved, hereyaProjectRootDir: root, oauthServerUrl: "https://example.eu/oauth/connect", hereyaProjectEnv: JSON.stringify(PROJECT_ENV) };
  for (const k of ["appLlmProvider", "devAgentWorker", "devAgentBedrockOrgs"]) delete process.env[k];
  Object.assign(process.env, env);
  const stackEnv = region ? { env: { account: "123456789012", region } } : {};
  return Template.fromStack(new DilayaConnectorLambdaStack(new cdk.App(), "EmbedStack", stackEnv));
}

type Res = { Properties: any; DependsOn?: string[] };
const all = (t: Template, type: string): [string, Res][] => Object.entries(t.findResources(type)) as [string, Res][];
/** The policies holding a statement that names the embedding model, with those statements. */
const grants = (t: Template) =>
  all(t, "AWS::IAM::Policy")
    .map(([id, p]) => ({ id, roles: p.Properties.Roles, hits: p.Properties.PolicyDocument.Statement.filter((s: any) => JSON.stringify(s).includes("titan-embed")) }))
    .filter((p) => p.hits.length > 0);
const withVar = (t: Template) => all(t, "AWS::Lambda::Function").filter(([, f]) => f.Properties.Environment?.Variables?.[VAR] !== undefined);

describe("embeddings on Bedrock", () => {
  it.each(["eu-west-1", "ca-central-1"])("%s: InvokeModel on that one model in that region, for the connector's role only", (region) => {
    const t = synth(region);
    const g = grants(t);
    expect(g).toHaveLength(1);
    expect(g[0].hits).toEqual([{ Action: "bedrock:InvokeModel", Effect: "Allow", Resource: `arn:aws:bedrock:${region}::foundation-model/amazon.titan-embed-text-v2:0` }]);
    const fns = withVar(t);
    expect(fns).toHaveLength(1);
    const [, fn] = fns[0];
    expect(fn.Properties.Environment.Variables[VAR]).toBe(region);
    // The same role carries the grant, and the function is updated after its policy: the variable never precedes the right.
    expect(g[0].roles).toEqual([{ Ref: fn.Properties.Role["Fn::GetAtt"][0] }]);
    expect(fn.DependsOn).toContain(g[0].id);
  });

  it.each([["another region", "eu-central-1"], ["no region known", undefined]])("%s: neither the grant nor the variable", (_name, region) => {
    const t = synth(region);
    expect(grants(t)).toHaveLength(0);
    expect(withVar(t)).toHaveLength(0);
  });

  it("the rollback switch of the apps' LLM does not touch it", () => {
    const t = synth("eu-west-1", { appLlmProvider: "openai" });
    expect(grants(t)).toHaveLength(1);
    expect(withVar(t)).toHaveLength(1);
  });
});
