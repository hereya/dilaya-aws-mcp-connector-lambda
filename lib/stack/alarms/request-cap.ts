import * as cdk from "aws-cdk-lib/core";
import * as logs from "aws-cdk-lib/aws-logs";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import type { StackContext } from "../context";

export function createRequestCapAlarm(stack: cdk.Stack, ctx: StackContext): void {
  const { alertOn, frontendAuthorizerRef } = ctx;
  // --- An org past its month is being refused requests -----------------
  // Past 105 % of a monthly allowance (requests or bandwidth) an organization
  // is served at a reduced rate, and what is beyond it is refused for the rest
  // of the minute; past 120 % its sites stop. Deliberate, but it must never be
  // something we learn about from the customer.
  //
  // The line it counts is written only when a request is actually refused, so
  // this alarm firing means real visitors were turned away. Once the edge flag
  // is set, a stopped site is answered at the edge and writes no more lines: the
  // alarm going back to OK does not mean the site is up again.
  if (frontendAuthorizerRef) {
    const requestCapFilter = new logs.MetricFilter(stack, "RequestCapFilter", {
      logGroup: frontendAuthorizerRef.logGroup,
      metricNamespace: "Dilaya/Connector",
      metricName: "RequestCapCut",
      filterPattern: logs.FilterPattern.literal('{ $.type = "request_cap" }'),
      metricValue: "1",
    });
    alertOn(
      new cloudwatch.Alarm(stack, "RequestCapAlarm", {
        metric: requestCapFilter.metric({
          period: cdk.Duration.minutes(5),
          statistic: "Sum",
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription:
          "Dilaya: visitors of an organization past its monthly allowance (requests or bandwidth) are " +
          "being refused. `action` in the line says which: `slowed` = past 105 %, sites UP at 60 requests " +
          "a minute for the whole org, only the excess refused; `stopped` = past 120 %, sites DOWN until " +
          "the 1st or until the allowance is raised (this alarm then clears by itself: the edge answers). " +
          "Not a fault, but it needs a human the same day: read the `request_cap` lines in the " +
          "FrontendAuthorizer log group for the org, the cause, the count and the cap. Either the customer should move up a " +
          "plan, or their allowance should be raised from the admin page — which takes effect within " +
          "a minute (the authorizer caches the caps for 60s).",
      })
    );
  }

}