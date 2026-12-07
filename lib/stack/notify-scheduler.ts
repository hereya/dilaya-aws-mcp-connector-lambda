import * as cdk from "aws-cdk-lib/core";
import * as iam from "aws-cdk-lib/aws-iam";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import type { StackContext } from "./context";

/**
 * Scheduled NOTIFICATIONS — the connector's notification module (src/notifications/) fires each
 * scheduled notification at its exact minute through EventBridge Scheduler: ONE one-shot `at()`
 * schedule per pending notification (ActionAfterCompletion DELETE), in a dedicated group, whose
 * target is the CONNECTOR Lambda itself with a marked envelope `{ __dilaya: "notify", org, id }`.
 * The connector only publishes a notification that is still pending in its own store and whose
 * time has come, so the envelope cannot do more than fire early-by-nothing what is already due.
 *
 * Delivery is IAM: Scheduler assumes the role below, which may invoke the connector function
 * only. The connector manages schedules ONLY inside this group; its pass-role is pinned to this
 * role AND to the Scheduler service.
 *
 * NO env var: the connector environment is at its 4 KB budget (test/connector-env-size.test.ts). Both names are
 * DERIVED, the connector rebuilding them the same way: the stack name is APP_CRON_GROUP_NAME minus its
 * "-app-crons" suffix (./app-crons.ts), the group is "<stack>-notify" and the role is named "<stack>-notify-<region>"
 * (IAM names are account-wide: the region keeps two pods of one account apart), its ARN built from AWS_ACCOUNT_ID.
 * A connector that cannot create a schedule falls back to its 5-minute sweep.
 *
 * Last in the stack on purpose: new resources and three connector role statements appended — nothing synthesized before it is re-ordered.
 */
/** The invoke role's name (at most 64 characters, the IAM limit). The connector rebuilds it the same way. */
export function notifyRoleName(stackName: string, region: string): string {
  const name = `${stackName}-notify-${region}`;
  if (!cdk.Token.isUnresolved(name) && name.length > 64) throw new Error(`notify invoke role name too long: ${name}`);
  return name;
}

export function createNotifyScheduler(stack: cdk.Stack, ctx: StackContext): void {
  const { fn } = ctx;
  const group = new scheduler.CfnScheduleGroup(stack, "NotifyScheduleGroup", {
    name: `${stack.stackName}-notify`,
  });
  const roleName = notifyRoleName(stack.stackName, stack.region);
  const role = new iam.Role(stack, "NotifyInvokeRole", {
    roleName,
    assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
      conditions: { StringEquals: { "aws:SourceAccount": stack.account } },
    }),
    description: "Assumed by EventBridge Scheduler to fire scheduled notifications on the connector.",
  });
  role.addToPolicy(
    new iam.PolicyStatement({
      actions: ["lambda:InvokeFunction"],
      resources: [fn.functionArn, `${fn.functionArn}:*`],
    })
  );
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule", "scheduler:GetSchedule"],
      resources: [`arn:aws:scheduler:${stack.region}:${stack.account}:schedule/${group.name}/*`],
    })
  );
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["iam:PassRole"],
      resources: [role.roleArn],
      conditions: { StringEquals: { "iam:PassedToService": "scheduler.amazonaws.com" } },
    })
  );
}
