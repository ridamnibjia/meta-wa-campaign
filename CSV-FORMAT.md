# Contact CSV — accepted format

Download [`contacts-template.csv`](contacts-template.csv) and replace the sample rows,
or export straight from Google Contacts — that export works unchanged.

## The short version

```csv
Name,Mobile Phone
Asha,+91 90000 00001
Sarah,+1 415 555 0123
```

One phone column is the only hard requirement — even the header row is optional
for a plain list of numbers.

> ## ✅ The one rule that matters
> **Write every number with its country code.** `+91…`, `+1…`, `+44…`, `+971…` —
> spaces, dashes and brackets are all fine, the `+` is optional.
>
> Do that and the rest of this page is trivia. A number that already carries a
> country code is passed through untouched, so nothing can be guessed wrong.
> Numbers *without* one are guessed at, and the guess is India unless the server's
> `.env` sets `DEFAULT_COUNTRY_CODE` (see below).

## Which columns are read

The parser matches column *headers*, not positions, so extra columns are ignored
and column order does not matter.

| Purpose | Header must match | Examples that work |
|---|---|---|
| Name | contains `First Name`, or **starts with** `Name` | `Name`, `First Name`, `FirstName`, `Name (display)` |
| Phone | contains `Phone`, `Mobile` or `WhatsApp`, or `Contact` followed by `No`/`Number` | `Mobile Phone`, `Phone 1 - Value`, `Home Phone`, `WhatsApp Number`, `Contact No.` |

If **no** header names a phone, the parser falls back to the column whose
*values* dial — ≥90% of them must be valid numbers — and the upload log says
which column was guessed. A file with no header row at all (just numbers)
loads the same way. Check the parsed preview before starting in either case.

- A row with **no matching name column** is still sent — the name becomes `Contact`.
- A row with **no usable phone number** is reported after the upload, with its
  row number — never silently dropped.
- If a row has *both* a mobile and a home number, **both are messaged** — one
  person, two sends, two charges. Delete the home column if you do not want that.
- `Given Name` alone will *not* be picked up (it neither contains `First Name`
  nor starts with `Name`). Google's export includes a plain `Name` column too, so
  its files are fine as-is.

## How phone numbers are cleaned

Every number is reduced to digits, so spaces, `+`, `-`, `(` and `)` are all fine.
Then:

| Input | Rule applied | Sent to Meta as |
|---|---|---|
| `9000000001` | 10 digits → assume India, prefix `91` | `919000000001` |
| `09000000003` | 11 digits starting `0` → drop the `0`, prefix `91` | `919000000003` |
| `+91 90000 00002` | already has a country code | `919000000002` |
| `+39 333 000 0004` | already has a country code | `393330000004` |
| `0044 20 7946 0958` | `00` international access prefix → drop it, country code follows | `442079460958` |
| `+45 1234 5678` | already has a country code — no India guess on top of a number that names its own | `4512345678` |
| `+0 98765 43210` | no real country code starts with `0`, so a leading zero after `+`/`00` is never one — Indian trunk zero | `919876543210` |
| `+98765 43210` | `+` with only 10 digits — not re-guessed; see below | `9876543210` |

A `+` or a `00` is trusted as naming the whole number, country code included,
however short that makes it — `+45 1234 5678` above is 10 digits, the same
length as a bare Indian mobile, and is sent exactly as given rather than
guessed at. The one exception is a leading zero straight after that `+` or
`00`: no country code starts with `0`, so the prefix was never real, and the
number is read as a bare Indian one instead.

A `+` immediately followed by exactly 10 digits starting `6`–`9` — the shape
of an Indian mobile typed without its `91` — is sent exactly as written
rather than guessed, because the same shape is also a real Singapore, New
Zealand or Maldives number; the upload result says how many numbers matched
this shape, so you can check whether they need a `+91` in front.

Rejected outright, no error shown, just skipped:

- fewer than 7 digits, or a final result shorter than 11 digits (8 if the
  number carried an explicit `+` or `00` country code) or longer than 15
- toll-free prefixes `1800`, `1860`, `1900` on a number written **without** a
  `+` — write one and the number is trusted as-is: `+1 860 555 1234` is a real
  Hartford, Connecticut number, not the Indian `1860` service line it collides
  with in bare digits
- Indian toll-free/shared-cost lines — `1800`, `1860`, `1900` after country
  code `91` — rejected with **or** without a `+`, because the country is not in
  doubt there: `+91 1800 123 4567` and `91 1800 123 4567` are both skipped

Duplicates are removed by the **cleaned** number, so `9000000001`,
`+91 90000 00002` and `091 90000 0001` collapse to one send. First row wins.

> ### ⚠️ What happens without a country code
> A bare 10-digit number is **assumed to be Indian**. That is a guess, and it is
> wrong for everyone else: a US number written as `4155550123` silently becomes
> `914155550123` and the send fails.
>
> The upload result says how many numbers in the file were guessed this way —
> check that count before you start a campaign on a list that is not Indian.
>
> This is exactly why the rule at the top of this page exists. Write
> `+14155550123` and no guess is made. The `91` fallback is a convenience for
> Indian lists that predate this guidance — do not rely on it.
>
> A business outside India sets `DEFAULT_COUNTRY_CODE` in `.env` (e.g. `971`).
> Then only a leading `0` is replaced by that code (`050 123 4567` →
> `971501234567`), a bare 10 digits is refused rather than guessed, and `none`
> refuses every number that has no country code.

## Limits and gotchas

- **UTF-8 or UTF-16.** Excel's "CSV (Comma delimited)", "CSV UTF-8" and
  "Unicode CSV" all work — a UTF-16 file is recognised by its BOM.
- **Quoted fields are read properly**, commas and line breaks included:
  `"Sharma, Asha"` stays one name, and a Notes column with a line break inside
  it does not break the rows after it.
- **Semicolon- and tab-separated files** are detected from the header line and
  parsed. Comma stays the default when in doubt.
- Blank lines are ignored. There is no row limit, but the whole file is held in
  memory — past ~50k rows, split it.
- **Format the phone column as Text in Excel before you type or paste numbers.**
  Left as a number, Excel stores `9000000001` and may save it as
  `9000000001.0` (read correctly — the `.0` is dropped and counted) or as
  `9.00E+09`, which has already lost digits and is refused with the row named.
- **A `"` inside a cell is just a character** unless it opens the cell, so a note
  like `wants 4" pipes` no longer swallows the rows after it.
- Cells that start with `=`, `+`, `-` or `@` are written with a leading `'` in
  every CSV this app exports, so a name cannot run as a spreadsheet formula.

## Before you upload

1. Everyone in the file must have **opted in** to hear from your business. Meta
   suspends templates over block and report rates, not over volume.
2. Numbers that previously tapped **Stop promotions** are skipped automatically —
   they stay in `opt-outs.json` across uploads and restarts, so re-uploading an
   old list will not re-message them.
3. After uploading, click **View all** to check the parsed name and `+number` for
   every row before you start. What you see there is exactly what will be sent.
