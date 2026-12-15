// Verify-auth-challenge — checks the OTP against the DynamoDB record keyed by
// (user_pool_id, email). Pool-agnostic; reused across every per-app pool.
//
// Errors are limited twice: 3 per code (below), and per address over a day —
// see mayCompare. Passkeys never come here.
const crypto = require("crypto");
const {
  DynamoDBClient,
} = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  GetCommand,
  DeleteCommand,
  UpdateCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  CognitoIdentityProviderClient,
  AdminUpdateUserAttributesCommand,
} = require("@aws-sdk/client-cognito-identity-provider");

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cognito = new CognitoIdentityProviderClient({});

const TABLE_NAME = process.env.OTP_TABLE_NAME;
const MAX_ATTEMPTS = 3;

// Wrong codes of one address in one pool. The first DAY_ERRORS of a UTC day are
// free; past them only WINDOW_ANSWERS answers are compared per 15-min window, the
// others are refused unread. So a person waits a quarter of an hour at most, and
// nobody can shut them out for the day by typing wrong codes for them.
const DAY_ERRORS = 20;
const WINDOW_ANSWERS = 3;
const WINDOW_S = 900;
const DAY_S = 86400;
// In the codes' own table, under sort keys no e-mail address can have.
const dayKey = (email, now) => `tries day ${Math.floor(now / DAY_S)} ${email.toLowerCase()}`;
const windowKey = (email, now) => `tries window ${Math.floor(now / WINDOW_S)} ${email.toLowerCase()}`;

async function add(poolId, key, by, ttl) {
  const res = await dynamo.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { pool_id: poolId, email: key },
      UpdateExpression: "ADD n :by SET #ttl = :ttl",
      ExpressionAttributeNames: { "#ttl": "ttl" },
      ExpressionAttributeValues: { ":by": by, ":ttl": ttl },
      ReturnValues: "UPDATED_NEW",
    })
  );
  return Number(res?.Attributes?.n);
}

/**
 * May this answer be compared with the code? Counted BEFORE the comparison, so
 * that answers sent together are limited like answers sent one by one; a right
 * one gives its count back (`forgive`). A counter that cannot be written throws:
 * the answer is refused, as when the code itself cannot be read.
 */
async function mayCompare(poolId, email, now) {
  const today = await add(poolId, dayKey(email, now), 1, now + 2 * DAY_S);
  if (today <= DAY_ERRORS) return true;
  const inWindow = await add(poolId, windowKey(email, now), 1, now + 2 * WINDOW_S);
  if (inWindow <= WINDOW_ANSWERS) return true;
  console.warn(
    JSON.stringify({
      type: "otp_errors_limited",
      ts: new Date().toISOString(),
      pool: poolId,
      address: crypto.createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 16),
      today,
      inWindow,
    })
  );
  return false;
}

/** A right code is no error. Best effort: at worst the day's count keeps one too many. */
const forgive = (poolId, email, now) =>
  add(poolId, dayKey(email, now), -1, now + 2 * DAY_S).catch((err) =>
    console.error("verify-auth-challenge: count not given back:", err?.name || err?.message || err)
  );

exports.handler = async (event) => {
  const email = event.request.userAttributes.email;
  const poolId = event.userPoolId;
  const emailVerified = event.request.userAttributes.email_verified === "true";
  const providedOtp = event.request.challengeAnswer;

  try {
    const result = await dynamo.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { pool_id: poolId, email },
      })
    );

    if (!result.Item) {
      event.response.answerCorrect = false;
      return event;
    }

    const { otp, ttl, attempts = 0 } = result.Item;
    const now = Math.floor(Date.now() / 1000);

    if (ttl < now) {
      await dynamo.send(
        new DeleteCommand({ TableName: TABLE_NAME, Key: { pool_id: poolId, email } })
      );
      event.response.answerCorrect = false;
      return event;
    }

    if (attempts >= MAX_ATTEMPTS) {
      await dynamo.send(
        new DeleteCommand({ TableName: TABLE_NAME, Key: { pool_id: poolId, email } })
      );
      event.response.answerCorrect = false;
      return event;
    }

    if (!(await mayCompare(poolId, email, now))) {
      event.response.answerCorrect = false;
      return event;
    }

    if (otp === providedOtp) {
      await forgive(poolId, email, now);
      await dynamo.send(
        new DeleteCommand({ TableName: TABLE_NAME, Key: { pool_id: poolId, email } })
      );

      if (!emailVerified) {
        await cognito.send(
          new AdminUpdateUserAttributesCommand({
            UserPoolId: poolId,
            Username: event.userName,
            UserAttributes: [{ Name: "email_verified", Value: "true" }],
          })
        );
      }

      event.response.answerCorrect = true;
    } else {
      await dynamo.send(
        new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { pool_id: poolId, email },
          UpdateExpression:
            "SET attempts = if_not_exists(attempts, :zero) + :inc",
          ExpressionAttributeValues: { ":zero": 0, ":inc": 1 },
        })
      );
      event.response.answerCorrect = false;
    }
  } catch (err) {
    console.error("verify-auth-challenge error:", err);
    event.response.answerCorrect = false;
  }

  return event;
};
