# Amazon Bedrock setup

The crew runs on **your own** AWS account and key. No key is included in this repo, and nobody can spend our credit by running it. The [demo](../README.md#try-the-demo) needs none of this.

## Your key

1. In the Amazon Bedrock console, create an API key in the region you want to use.
2. Put it in `.env` as `AWS_BEARER_TOKEN_BEDROCK`, and set `AWS_REGION`. Never commit `.env`.

**Keys can expire.** The key we used expires on December 27, 2026. If the crew worked before and Bedrock starts refusing the key, create a new one and update `.env`.

## Set a spending limit

We suggest starting with a monthly limit of **$30**. First check what you have already spent this month in Cost Explorer. If you are already over the limit, an automatic block will stop your key soon after you create it.

Ours is **$85** for December 2026. Building, testing and running the crew had already used about $56, so our first limit of $30 blocked the key at once.

### 1. Get a warning

1. Open **Billing and Cost Management**, then **Budgets**, then **Create budget**.
2. Choose **Customize (advanced)**. If **AI cost budget** is listed, use it, because it tracks Bedrock within minutes. If not, choose **Cost budget**. Our console did not list it, but AWS accepted it through the command line.
3. Set it to monthly and enter your limit, such as $30.
4. For a normal cost budget, leave **credits** out of the calculation. Otherwise free credit can hide what you are really using.
5. Add alerts at 80% and 100%. AI cost budgets send email only once a day, so add an Amazon SNS topic if you want each alert as it happens.

### 2. Stop the key automatically

A normal cost budget can attach a policy that blocks the key when the limit is reached.

1. In IAM, create this policy:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Deny",
         "Action": ["bedrock:CallWithBearerToken", "bedrock-mantle:CallWithBearerToken"],
         "Resource": "*"
       }
     ]
   }
   ```

2. Create an IAM role that lets AWS Budgets attach that policy. AWS explains this in [Setting up a role for budget actions](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-action-role.html).
3. In the budget, add an action at 100% that attaches the policy to the IAM user your Bedrock key belongs to. Its name starts with `BedrockAPIKey-`. Choose to run it automatically.

A new key may belong to a new IAM user. If you replace the key, check that the action still points to the right one.

### 3. If the key gets blocked

Bedrock refuses the key with a 403 error that names your blocking policy. To use the key again:

1. Raise the limit in every budget you made.
2. Open the budget with the action and reverse the action. This removes the policy from the key's user.
3. Reset the action, so it can block the key again at the new limit.

### What to expect

- **This is a safety net, not an exact cut-off.** Normal cost data updates only a few times a day and can be up to a day late, so spending can pass the limit before the block starts.
- **The crew has its own limit too.** It stops at about $25 of estimated Tirion cost per night. Change it with `MAX_TIRION_COST_USD`. This does not count the Scout, Reviewer and final check calls.
