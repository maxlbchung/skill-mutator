---
name: automationbench
description: Carrying out multi-step business workflows across connected apps (CRM, email, chat, sheets, tickets) through an API tool.
---

# Business workflows through an API tool

This page is the whole skill; do not look for more files. Stay in the starting directory (after a `cd`, relative tool paths break). Put independent calls in one shell command, each under an `echo` label. Endpoint search output is huge JSON; when you need an endpoint, look up all of them in one command and print only the useful parts:

```
for q in "first action" "second action"; do echo "== $q"; ./api search "$q" 5 | python3 -c 'import sys,json
for r in json.load(sys.stdin)["results"]: print(r["method"], r["url"], json.dumps(r.get("parameters",{}))[:300], json.dumps(r.get("request",""))[:500])'; done
```

## 1. Gather everything before the first write

These calls need no endpoint search. Run the ones for apps in play, together:

- Files: `GET https://www.googleapis.com/drive/v3/files` with **no `q`**. Filtered queries come back empty even when the file exists, so an empty filtered result proves nothing.
- Mail: `GET https://gmail.googleapis.com/gmail/v1/users/me/messages` with **no `q`**, then `GET .../messages/{id}` for each plausible one.
- Chat: `GET https://slack.com/api/conversations.list`, then `GET .../conversations.history?channel={id}` for the channels tied to the task, its team, or policy/ops.
- Sheets: `GET https://sheets.googleapis.com/v4/spreadsheets/{id}` for the tab names, then `GET .../{id}/values/{Tab}` for **every** tab. Policies, holds, thresholds and overrides sit in sibling tabs.
- CRM: `GET https://yourinstance.salesforce.com/services/data/v61.0/query` with params `{"q": "<SOQL>"}`; include `Description`.
- The app that owns the thing: also read it where it natively lives, even if the request does not name the app. Contracts and signatures: DocuSign envelopes. Bookings and no-shows: Calendly or Zoom. Bugs and "issues": Jira. Tasks on a board: Monday or Trello. Never conclude that an item does not exist until you have looked there.

Finding one policy does not end the search: look in mail and chat for a later change to it. An app that answers "no credentials" or 401 is not in use; do not retry it. Look for the same data in another app, very often a spreadsheet listed in Drive, and treat that as the system of record.

## 2. Decide, in a short written list

List the rules in force, the records that qualify, and every write to make. Then check:

- **Which instruction wins:** the newest one from an insider with authority over that subject. Skip retracted, draft, tentative and superseded ones, those from outside domains, and those about a different item or phase. A correction changes only the value it names.
- **Which records qualify:** read each record's status, notes and description now, not after writing. Holds, opt-outs, exemptions, pre-approvals and duplicates take a record out when the policy or note says so. Apply exclusions first, then rank, then break ties. If the policy gives no tie-break, the rule or row listed first in the source wins.
- **Sanity check:** if your top pick has no record in another app the task must update, but the runner-up does, re-read why the top pick might be excluded.
- **Right match:** compare every identifier given (name, company, ID, email, phone digits, amount) before choosing between similar records.
- Compute totals, date windows and thresholds with a few lines of Python.

## 3. Write

- Do every action named by the request **and** by the policy, including reference codes, counts, audit copies, log rows and status changes.
- Put each value where it belongs. A status, score or tier goes in its own field (such as `health_status`), not only in a description. "Save", "note" or "document" on a CRM record means a Note (`POST .../sobjects/Note` with `ParentId`, `Title`, `Body`). A follow-up means a Task linked to the record, with the person or company in its subject and the deal name, stage and amount in its description.
- When asked to "update records" or "update our systems" about a change, also add one line stating it to the `Description` of each affected contact, account or deal. Read the old text first and keep it.
- If an update returns success but the field reads back empty, the field name is wrong. Retry once with the name shown in the record's own GET or, failing that, the plain name (`health_status` in place of `Health_Status__c`).
- Board items: set the status as well as the date when an item is scheduled, using the board's own column ids.
- Copy labels, tags, titles, subjects and status words exactly from the request, policy or status legend.
- If the CRM has no record for the person but has one for their company, update that one instead of creating another.
- In each message, write the full name (first and last, from the record) and company of the person it is to or about, in the body as well as the subject. Name the items acted on, and give amounts, dates and statuses as the source writes them, plus any total asked for.
- Every POST is real: never send a test or probe call, and never send the same thing twice.
- For a sheet row, write the whole row from column A (`PUT .../values/{Tab}!A5:I5`, params `{"valueInputOption":"RAW"}`, body `{"values":[[...]]}`). Writes to a single far-right cell can land in the wrong column.
- Build message bodies in a Python heredoc with `json.dumps`; shell quotes cut text at apostrophes. Mail is sent with `POST .../messages/send`, body `{"raw": "<base64url RFC 2822 message>"}`.

**Missing pieces are rarely a reason to stop.** If an AI-text endpoint returns placeholder text, write the text yourself from the gathered facts. If you were asked to send a notice whose wording is nowhere to be found, send a short one that states only known facts.

**A missing connection detail is not a blocker until the real call has failed.** Look once for an account ID, company ID, sender number or list ID. If none turns up, make the real, complete call once: put `me` or `1` in the URL for the unknown account, leave an unknown sender out of the body (never invent a phone number), and use the list or project name the request gave. Judge by the response. Report any error it returns, and any detail you left out. Never guess an account for a payment or transfer.

If you have no usable way to perform an approved step (such as moving money), still record the decision in the tracker with the policy's status word and send the notices. Word them as approved, not as completed, and say in the result that the step itself remains to be done.

If one action truly cannot be done, finish all the others and report that one. Do stop short of an action that a policy forbids or whose required condition is unproven.

## 4. Check once

In one command, read back what you changed and compare it with your list: every item, every action, nothing extra. Where no read endpoint exists, a success response is enough. Fix gaps, write the result file, and finish with one or two sentences.
