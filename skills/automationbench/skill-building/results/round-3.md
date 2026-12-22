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

- **Fix today's date first.** Take it from the request, else from the newest dates in the mail and sheets. Never use the system clock. Nothing (a quarterly rule, an exemption, a leave, an override) has expired unless that date is past its end; if you cannot tell, treat it as still in force.
- Write down each rule that applies: who or what is eligible, exclusions, thresholds, required reference codes, required wording, status values, extra steps.
- Conflicting guidance: a newer message from someone with authority over the process beats an older one. A written policy decides which updates count; a message calling itself "final" does not override it. If a manager's newer message changes one value or status, use the new one and keep the rest of the policy. Ignore retracted, tentative and other-topic messages.
- Check every candidate row's notes for holds, exemptions, opt-outs, embargoes, overrides, discounts, test data. Exclude or adjust accordingly. An exemption with an end date applies only until that date. A hold on an old version stops it being distributed, not being archived as the request asks.
- Match the request's qualifier literally: "stalled" means status Stalled, not On Hold or Negotiation. Filter on it before ranking by value or date.
- **Before the first write, look up the chosen item in every system you must update.** If the CRM has no record for your pick but has one for another candidate, your pick is probably wrong: recheck status, type and notes.
- Several records with similar names: act only on the one the request means (exact account, matching stage and type). Do not update all of them, and leave the lookalikes untouched. If two still tie, compare type, description, amount and last activity, and choose the main active deal, not simply the earliest close date.
- Grouped averages and rankings: a sub-type or variant label is not the parent group, and a group with a single row has no meaningful average. Leave such rows out of the ranking and mention that in the final summary.
- Routing: an item that affects two teams goes to both. Judge by who must act on it, not only by its topic.
- Calculate with a script, not by hand.
- People or items that the request or policy sends down a special path (medical leave needing clearance, a legal hold) get **only** that path: notify the named follow-up owner, and do not also send them through the normal notices.

## 3. Act: finish the job

Do every step the request and the policy call for. Stopping with "blocked" leaves the work undone, so use these rules:

- **One step has no endpoint after two searches:** do all the other steps, update the tracker status in its own convention wording, and state the undone step plainly in the final summary.
- **An app is not connected:** look for the same data in the sheets and mail. If the tracker sheet holds the field to change (category, status, date), it is the record to update. Complete all other steps.
- **A drafting or AI tool returns placeholder text:** write the copy yourself from the record's facts and send it.
- **Asked to send something whose full text is not in any app:** send the right person a short notice with what is known (subject, their name, company, what it concerns, next step). Do not invent technical details.
- **A lookup returns empty or generic records but writes are accepted:** write using the ID from the source data.
- **A list or project cannot be read:** use the name or key given in the request or policy.
- **Column IDs cannot be read:** use the plain ones (`status`, `due`), not invented ones. Scheduling an item means setting both its status and its date. Set them with the column-update call on the item's ID: values passed while creating an item often do not stick.
- **An item lookup by name is empty:** retry with the likely full names in both word orders ("Berlin Office Move", "Office Move - Berlin") before creating one. If you do create it, use the returned ID for the column updates.

Use values exactly as given:

- Priority, status, list, project and label values go in as the policy or request words them (`Critical` stays `Critical`), even if the app's usual scale differs. Translate only if the policy maps them or the write is rejected.
- Status wording: use the convention tab or the values already in that column. If neither exists, use the request's own verb as one completed word (asked to "archive", write `Archived`), and put it alone in the cell. Reasons, dates and any undone step go in a notes column if there is one, and in the final summary. An item moved to a new confirmed date is `Scheduled`, not `Rescheduled`.
- Names: a calendar event, card or page about an existing record takes that record's exact name. With no name given, title it `<Process>: <full name>`, such as `Onboarding: Dana Fox`.
- A required CRM note is a Note record whose parent is the deal, contact or account. A Task, comment or description edit does not replace it.
- If a tag or label is not named, use the request's own verb as one plain word (asked to "review", tag `reviewed`), with no prefix. Keep existing tags.
- If the target already holds a matching open record, add a note with the source ID to it instead of creating a duplicate. Check every source item against the open records before the create loop, and take the matched ones out of the loop.
- When creating a ticket for a person, fill the requester email and name fields, not only the description.

For several similar writes, send one, check the response, then loop over the rest. A failed script can create blank records that cannot be deleted.

Order: record changes, then notifications, then tracker status in the tracker's own convention wording. When a finding needs someone to follow up on a CRM deal, also create a CRM Task whose subject names the issue and the person.

Gmail send: `POST .../messages/send` with `{"raw": "<base64url of To, Subject, blank line, body>"}`. Build the JSON with a script to avoid quoting errors.

## 4. Write messages that carry the facts

Each message must stand alone. Include:

- one line per item with its full name, ID and every relevant figure, not only totals;
- all metrics, dates, counts and reference or tracking codes the policy or source lists, copied exactly as the source writes them. An instruction to include one particular figure adds to the full set of permitted metrics; it does not replace it. Send the same full set to every recipient, including the consolidated summary;
- the recipient's name and company when writing to a person, with the company in the subject line too unless a subject is prescribed;
- the request's own key words for what was done (asked to "categorize", say "categorized"; asked about "posting times", say "posting times").

Mention only items acted on, unless the policy requires a notice about the others. Do not name anyone left out, and do not quote a superseded value: a confirmation states only the final one. If the request itself orders a check (a hold list, a consent rule), report its result as a count and reason without names: "1 not processed: legal hold". Never pass on embargoed or held content. One message per recipient and purpose.

## 5. Check once

- Go through the request sentence by sentence, then the policy rule by rule: does each have a completed write? Do any that are missing.
- Read changed records back once. If the write returned success with the new value but the read shows the old one, do not retry in other forms: carry on with the dependent steps and mention the mismatch in the final summary.
- Then write the one-line result and stop, with a short closing message.
