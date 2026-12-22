---
name: automationbench
description: Carrying out multi-step business workflows across connected apps (CRM, email, chat, sheets, tickets) through an API tool.
---

# Business workflows through an API tool

This file is the whole skill; there is nothing else to open. Stay in the starting directory (a `cd` breaks relative tool paths) and batch independent calls into one command.

## 1. Take inventory first (one batch)

The endpoint search finds endpoints, never business data or policies. Policies, corrections and overrides live inside the apps, often in one the request does not name. So before deciding anything, list all three stores **without a filter** (filters often return nothing even when the data exists):

- Drive files: `GET https://www.googleapis.com/drive/v3/files` `{"pageSize":100}`
- Gmail: `GET https://gmail.googleapis.com/gmail/v1/users/me/messages` `{"maxResults":100}`
- Slack: `GET https://slack.com/api/conversations.list`

Then, in a second batch, open everything plausibly related:

- Email: `GET .../messages/{id}` `{"format":"full"}`. Read policy, update, correction and exception mails in full.
- Slack: `GET https://slack.com/api/conversations.history` `{"channel":"<id>","limit":100}` for each relevant channel.
- Spreadsheet: `GET https://sheets.googleapis.com/v4/spreadsheets/{id}` lists the tabs; then `GET .../{id}/values:batchGet` `{"ranges":["Tab One","Tab Two"]}`. Read **every** tab: policy, config, format, rate and convention tabs hold the rules.
- CRM: read the records in question plus their description, notes and account fields. Salesforce takes SOQL at `/services/data/v61.0/query` `{"q":"SELECT ..."}`.

If a store says it is not connected, skip it and use the others. For other endpoints run a specific search ("monday update column value") with a small result count, and use the URL it prints. If a path placeholder such as a company or account ID is unknown, try the call with the literal placeholder, a plain value like `company`, and with that segment removed.

Stop searching once all connected stores have been listed and the relevant items read. If there is still no policy, go on with the request as written.

## 2. Decide

- Write down each rule that applies: who or what is eligible, exclusions, thresholds, required reference codes, required wording, status values, extra steps.
- Conflicting guidance: a newer message from someone with authority over the process beats an older one. A written policy decides which updates count; a message calling itself "final" does not override it. Ignore retracted, tentative and other-topic messages.
- Check every candidate row's notes for holds, exemptions, opt-outs, embargoes, overrides, discounts, test data. Exclude or adjust accordingly. An exemption with an end date applies only until that date.
- Several records with similar names: act only on the one the request means (exact account, matching stage and type). Do not update all of them, and leave the lookalikes untouched.
- Calculate with a script, not by hand.

## 3. Act: finish the job

Do every step the request and the policy call for. Stopping with "blocked" leaves the work undone, so use these rules:

- **An app is not connected:** look for the same data in the sheets and mail. If the tracker sheet holds the field to change (category, status, date), it is the record to update. Complete all other steps.
- **A drafting or AI tool returns placeholder text:** write the copy yourself from the record's facts and send it.
- **Asked to send something whose full text is not in any app:** send the right person a short notice with what is known (subject, their name, company, what it concerns, next step). Do not invent technical details.
- **A lookup returns empty or generic records but writes are accepted:** write using the ID from the source data.
- **A list or project cannot be read:** use the name or key given in the request or policy.
- **Column IDs cannot be read:** use the plain ones (`status`, `due`), not invented ones. Scheduling or rescheduling an item means setting both its status and its date.

Order: record changes, then notifications, then tracker status in the tracker's own convention wording. When a finding needs someone to follow up on a CRM deal, also create a CRM Task whose subject names the issue and the person.

Gmail send: `POST .../messages/send` with `{"raw": "<base64url of To, Subject, blank line, body>"}`. Build the JSON with a script to avoid quoting errors.

## 4. Write messages that carry the facts

Each message must stand alone. Include:

- one line per item with its full name, ID and every relevant figure, not only totals;
- all metrics, dates, counts and reference or tracking codes the policy or source lists, copied exactly as the source writes them;
- the recipient's name and company when writing to a person;
- the request's own key words for what was done (asked to "categorize", say "categorized"; asked about "posting times", say "posting times").

Mention only items acted on, unless the policy requires a notice about the others. Never pass on embargoed or held content. One message per recipient and purpose.

## 5. Check once

- Go through the request sentence by sentence, then the policy rule by rule: does each have a completed write? Do any that are missing.
- Read changed records back once. If the write returned success with the new value but the read shows the old one, do not retry in other forms: carry on with the dependent steps and mention the mismatch in the final summary.
- Then write the one-line result and stop, with a short closing message.
