import * as cdk from "aws-cdk-lib/core";
import { Construct } from "constructs";
import { emptyContext } from "./stack/context";
import { readStackConfig } from "./stack/config";
import { readProjectEnv } from "./stack/project-env";
import { createHandlerFunction } from "./stack/handler-function";
import { createCapabilityAlarm } from "./stack/capability-alarm";
import { createAlarmRelay } from "./stack/alarm-relay";
import { attachDependencyPolicies } from "./stack/handler-policies";
import { createAppLambdaBoundary } from "./stack/app-lambda-boundary";
import { createRuntimeLayer } from "./stack/runtime-layer";
import { createAppAuthTriggers } from "./stack/app-auth-triggers";
import { createMcpAuthorizer } from "./stack/mcp-authorizer";
import { createHttpApi } from "./stack/http-api";
import { configureStageSettings } from "./stack/stage-settings";
import { createAccessLogFilters } from "./stack/access-log-filters";
import { createPrmLambda } from "./stack/prm";
import { createRoutes } from "./stack/routes";
import { createBillingRoutes } from "./stack/routes-billing";
import { createFrontendAuthorizer } from "./stack/frontend-authorizer";
import { createAuthLambda } from "./stack/auth-lambda";
import { createAppCrons } from "./stack/app-crons";
import { grantAppLambdaManagement } from "./stack/app-lambda-iam";
import { grantConnectorSsm } from "./stack/connector-ssm";
import { setConnectorEnv } from "./stack/connector-env";
import { createAppStateTable } from "./stack/app-state-table";
import { grantCognitoProvisioning } from "./stack/cognito-provisioning-iam";
import { createCustomDomainDns } from "./stack/custom-domain-dns";
import { resolveAppContentDomain } from "./stack/app-content/domain";
import { createOtpSender } from "./stack/app-content/otp-sender";
import { createStaticAssets } from "./stack/app-content/static-assets";
import { createAppHostRouter } from "./stack/app-content/router-function";
import { createAppContentPolicies } from "./stack/app-content/policies";
import { createAppContentDistribution } from "./stack/app-content/distribution";
import { wireConnectorToAppContent } from "./stack/app-content/connector-wiring";
import { grantByodDistributions } from "./stack/app-content/byod-iam";
import { grantDomainPurchase } from "./stack/app-content/domain-purchase-iam";
import { createOriginRestamp } from "./stack/app-content/origin-restamp";
import { appContentOutputs } from "./stack/app-content/outputs";
import { consumeAppContentEdge } from "./stack/app-content/consumer";
import { applyForgeProvider } from "./stack/forge-provider";
import { createSubdomainRewrite } from "./stack/frontend-distribution/edge-function";
import { createFrontendDistribution } from "./stack/frontend-distribution/distribution";
import { seedViewerCert } from "./stack/frontend-distribution/viewer-cert-seed";
import { grantCustomDomainManagement } from "./stack/frontend-distribution/iam";
import { createFrontDoor } from "./stack/front-door";
import { applyReservedConcurrency } from "./stack/reserved-concurrency";
import { createCoreAlarms } from "./stack/alarms/core";
import { createHeadroomAlarms } from "./stack/alarms/headroom";
import { createTrafficAlarms } from "./stack/alarms/traffic";
import { createRateGuardAlarm } from "./stack/alarms/rate-guard";
import { createRequestCapAlarm } from "./stack/alarms/request-cap";
import { createPlatform5xxAlarm } from "./stack/alarms/platform-5xx";
import { createMcpRefusalsAlarm } from "./stack/alarms/mcp-refusals";
import { createAppStateAlarms } from "./stack/alarms/dynamodb";
import { createSweepTick } from "./stack/sweep-tick";
import { createFilesDomain } from "./stack/files-domain";
import { consumeFilesPublicHost } from "./stack/files-transfer/public-host-consumer";
import { createRegionRouter } from "./stack/region-router/distribution";
import { applyPodTrust } from "./stack/region-router/pod-trust";
import { wireSecondaryPod } from "./stack/secondary-pod";
import { grantReplicaBucket } from "./stack/replica-bucket";
import { createWifSigning } from "./stack/wif-signing";
import { createDevAgentWorker } from "./stack/dev-agent-worker";
import { createEdgeAlarms } from "./stack/alarms/edge";
import { createAppUiFrame } from "./stack/app-ui-frame";
import { grantConnectorAppLlmBedrock } from "./stack/app-llm-bedrock";
import { grantConnectorEmbeddings } from "./stack/embeddings-bedrock";
import { createNotifyScheduler } from "./stack/notify-scheduler";
import { createMailLambda } from "./stack/mail-lambda";
import { createInboundMail } from "./stack/inbound-mail";

/**
 * The connector's deploy stack, as an ordered list of build steps.
 *
 * Each step lives in `lib/stack/` and takes (stack, ctx): it reads what earlier
 * steps produced off the context and writes back what later ones need. Every
 * construct is still created with THIS stack as its scope, so logical ids — and
 * therefore the deployed resources — are exactly what they were when this was
 * one 3 100-line constructor.
 *
 * THE ORDER BELOW IS LOAD-BEARING. `addToRolePolicy` appends to the connector
 * role in call order, so re-ordering two steps re-orders the synthesized policy
 * document; and a step reads context fields that only an earlier step sets.
 * `scripts/synth-golden.ts` is what proves a change here kept the template
 * intact — neither `tsc` nor a green `cdk synth` can see either kind of drift.
 */
export class DilayaConnectorLambdaStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const ctx = emptyContext(this);

    readStackConfig(this, ctx);
    readProjectEnv(this, ctx);

    createHandlerFunction(this, ctx);
    createCapabilityAlarm(this, ctx);
    createAlarmRelay(this, ctx);
    // Functions alarmed (Errors/Throttles) at the end: collected as built, several live in feature-conditional blocks.
    ctx.monitoredFunctions.push({ label: "Handler", fn: ctx.fn });

    attachDependencyPolicies(this, ctx);

    createAppLambdaBoundary(this, ctx);
    createRuntimeLayer(this, ctx);
    createAppAuthTriggers(this, ctx);

    createMcpAuthorizer(this, ctx);
    createHttpApi(this, ctx);
    configureStageSettings(this, ctx);
    createAccessLogFilters(this, ctx);
    createPrmLambda(this, ctx);
    createRoutes(this, ctx);
    createBillingRoutes(this, ctx);

    createFrontendAuthorizer(this, ctx);
    createAuthLambda(this, ctx);

    // --- Org Lambda: per-app Lambda management permissions ---
    ctx.appLambdaArnPattern = `arn:aws:lambda:${this.region}:${this.account}:function:${ctx.appLambdaNamePrefix}*`;
    createFrontDoor(this, ctx);
    createAppCrons(this, ctx);
    grantAppLambdaManagement(this, ctx);
    grantConnectorSsm(this, ctx);
    setConnectorEnv(this, ctx);
    wireSecondaryPod(this, ctx);
    createAppStateTable(this, ctx);
    grantCognitoProvisioning(this, ctx);

    // --- Custom domain + DNS ---

    const { customDomain, customDomainZone } = ctx;
    if (customDomain && customDomainZone) {
      if (!ctx.wildcardCertificateArn) {
        throw new Error(
          "wildcardCertificateArn is required when customDomain is set"
        );
      }

      createCustomDomainDns(this, ctx);

      if (ctx.appContentDomain && ctx.appContentHostKvsArn) {
        // A secondary pod serving its sites through the primary's edge.
        consumeAppContentEdge(this, ctx);
      } else if (ctx.appContentDomain) {
        resolveAppContentDomain(this, ctx);
        createOtpSender(this, ctx);
        createStaticAssets(this, ctx);
        createAppHostRouter(this, ctx);
        createAppContentPolicies(this, ctx);
        createAppContentDistribution(this, ctx);
        wireConnectorToAppContent(this, ctx);
        grantByodDistributions(this, ctx);
        grantDomainPurchase(this, ctx);
        createOriginRestamp(this, ctx);
        appContentOutputs(this, ctx);
      }

      // -------------------------------------------------------------------
      // CloudFront distribution for frontend (*.{customDomain})
      // -------------------------------------------------------------------

      // Once per account (us-east-1 cert, global CloudFront function name,
      // *.<customDomain> record): never on a secondary pod (pod-topology.ts).
      if (ctx.cognitoUserPoolId && ctx.cognitoClientId && !ctx.skipGlobalResources) {
        createSubdomainRewrite(this, ctx);
        createFrontendDistribution(this, ctx);
        seedViewerCert(this, ctx);
        grantCustomDomainManagement(this, ctx);
      }

      new cdk.CfnOutput(this, "ServiceUrl", {
        value: `https://${customDomain}`,
      });
      const ownedOrigin = ctx.originDomain ?? ctx.originAlias;
      if (ownedOrigin) {
        new cdk.CfnOutput(this, "OriginUrl", {
          value: `https://${ownedOrigin}`,
        });
      }
    } else {
      new cdk.CfnOutput(this, "ServiceUrl", {
        value: ctx.httpApi.apiEndpoint,
      });
    }

    applyReservedConcurrency(this, ctx);
    createCoreAlarms(this, ctx);
    createHeadroomAlarms(this, ctx);
    createTrafficAlarms(this, ctx);
    createRateGuardAlarm(this, ctx);
    createRequestCapAlarm(this, ctx);
    createPlatform5xxAlarm(this, ctx);
    createMcpRefusalsAlarm(this, ctx);
    createAppStateAlarms(this, ctx);

    // Last on purpose: it only adds resources and one env var, so appending it cannot re-order anything above.
    createFilesDomain(this, ctx);
    consumeFilesPublicHost(this, ctx); // a secondary pod on the primary's files host; inert without filesPublicHost

    createSweepTick(this, ctx); // after it, same reason: a rule + a resource policy, no role statement, no env var

    // Région Canada P1 (region-router/config.ts), last for the same reason: inert when absent; when on, new resources, outputs and one env var.
    applyPodTrust(this, ctx);
    createRegionRouter(this, ctx);

    grantReplicaBucket(this, ctx); // Région CA P2 lot 3, last: two role statements appended, nothing re-ordered.
    createWifSigning(this, ctx); // last for the same reason: one role statement appended, one env var
    applyForgeProvider(ctx); // last: one env var, only for forgeProvider=forgejo
    createEdgeAlarms(this, ctx); // after every distribution; new resources only (alarms/edge.ts)
    createDevAgentWorker(this, ctx); // after the WIF key; inert unless devAgentWorker=true (then +1 connector statement)
    createAppUiFrame(this, ctx); // last: inert unless appUiFrame=true (then new resources, one bucket statement, one env var)
    grantConnectorAppLlmBedrock(this, ctx); // last: on an EU pod two connector statements (Bedrock Haiku); appLlmProvider=openai adds one env var
    createNotifyScheduler(this, ctx); // last: scheduled notifications (EventBridge Scheduler group + invoke role, three connector statements, two env vars)
    createMailLambda(this, ctx); // last: personal mailboxes (KMS key + mail Lambda + its poller: schedule, queue, alarms; two connector statements, no connector env var)
    createInboundMail(this, ctx); // last: app addresses (SES receiving), inert unless inboundMail=true (then new resources + one connector statement)
    grantConnectorEmbeddings(this, ctx); // last: embeddings on Bedrock in this region (one connector statement + one env var), nothing in an unlisted region
  }
}
