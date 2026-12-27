# Order dispatch

An add-on for a business whose own order system should tell the customer on WhatsApp when the goods have left. The order
system hands over the facts of a dispatch, the invoice and the proof; this add-on makes one PDF of them, sends it to the
customer with an approved template, and files the message in the customer's chat like any other.

Everything about this connection is in this folder. The app itself does not know of it: without `ORDER_DISPATCH_KEY` in
`.env` nothing here is loaded, no table is made and no route exists.

| File | What it does |
|---|---|
| `index.js` | The requests below, and the page `/order-dispatch` |
| `send.js` | One message: made, sent, tried on the next number, followed until delivered. Its table, `order_dispatch` |
| `message.js` | Which template a dispatch gets, and the words of its variables |
| `templates.js` | The templates' texts |
| `submit.js` | Shows how the templates stand at Meta, and submits those it does not have |
| `pdf.js` | One PDF of the invoice and the proof |
| `history.js`, `page.html` | The list of messages at `/order-dispatch`, behind the dashboard password, and the PDF of a message, there and in the customer's chat |
| `test.js` | The tests: `npm test --prefix integrations/order-dispatch`. They reach no network and need no `.env` |

## What it promises

- **One message a key.** The order system names each message with a key. Asked twice, at the same moment or after an
  answer that got lost, the customer gets one message.
- **The next number.** When WhatsApp does not deliver to a number, the customer's next number gets the same message. WhatsApp
  often says so only after it took the message, so this also happens minutes or hours later, by itself. At night it waits for
  the morning. With no number left the message has failed at once, at night too: nothing is sent then. A number WhatsApp
  refused before is tried last.
- **Meta's own error.** Every refusal is answered with Meta's code and exact words, and the last four digits of the number.
  Nothing is guessed: Meta has one error, `131026`, for several causes and does not say which. When the number has written to
  us, the answer says so with the day.
- **Nothing claimed that is not there.** The message says that the bilty or the proof is attached only when it is in the PDF.
  A proof that could not be opened is left out, and the answer says so. A PDF that is locked only against changes is joined
  like any other; one that asks for a password cannot be.

## Switch it on

1. Install its packages, beside the app's own: `npm ci --omit=dev --prefix integrations/order-dispatch`. It needs `sharp`,
   which comes ready-made for Linux (x64 and ARM), macOS and Windows; nothing is compiled.
2. Add to the app's `.env`:

   ```
   ORDER_DISPATCH_KEY=       # 32 characters or more, the same in the order system: openssl rand -hex 32
   ORDER_DISPATCH_BUSINESS=  # the name the messages end with
   ORDER_DISPATCH_CONTACT=   # the sentence that says how to reach the business: For any query, call us on ...
   ```

   The last two are read only by `submit.js`.
3. Submit the templates: `node integrations/order-dispatch/submit.js --submit`. Without `--submit` it only shows how they
   stand. Meta reviews them, usually within a day.
4. Restart the app. Its log says `Add-on order-dispatch is on.`

The app's Docker image does not hold the packages of add-ons. To use this one in a container, add
`RUN npm ci --omit=dev --prefix integrations/order-dispatch` to the Dockerfile after `COPY`.

## When a customer says that nothing came

Behind the dashboard password there are two places to look:

- **The customer's chat in the inbox.** Choose **Everyone**, or search for the name or the number: customers who never replied are there
  too. The message says when it was sent, delivered and read, and **Open Invoice ... .pdf** over its text shows the very PDF the customer
  got, for the 30 days Meta keeps it. A message WhatsApp refused opens under the line above the chat, with Meta's reason. Every
  number is a chat of its own.
- **`/order-dispatch`**, the list by order, with each number that was tried and what Meta said of it.

## The templates

| Template | Sent when |
|---|---|
| `dispatched_with_invoice_and_bilty` | By a carrier, with the bilty in the PDF |
| `dispatched_with_invoice` | By a carrier, with no bilty; also by courier, and in place of the first until Meta has approved that one. The LR line then says the bilty or the receipt is attached |
| `dispatched_by_vehicle` | By bus or by the business's own vehicle |
| `collected_at_counter` | Collected by the customer |

The words that reach a customer are always Meta's approved copy, read back from Meta before each message. To change the words of
a message, add a template here under a new name and put it first in `messagesFor` (`message.js`): the old one carries on until Meta
has approved the new one.

## How a message stands here

A row of `order_dispatch` is one key. Its state:

- `making`: the PDF, the template or the upload is in hand; nothing is with Meta. After a restart it simply starts again.
- `asked`: Meta was asked to send it and has not answered, so it may have the message. It is not sent again until Meta's own
  report says it has it (every report carries the tag the message was sent with), or ten minutes pass without one. After a
  restart the ten minutes count from the start, as Meta brings a report it could not deliver only once the app is up again.
  The look every minute then sends it again by itself.
- `sent`: Meta took it. How it went on is in the app's table `messages`, by its id. When Meta reports a refusal, the message goes
  to the next number: in the same request if the report comes at once, else within a minute of it. When Meta cannot be reached
  at that moment, the next minute tries again. With no number left the message is `failed` as soon as anyone asks for it, and
  within a minute when nobody does.
- `failed`: nobody got it, and the same key may be sent again.

A refusal moves on to the next number only when it is about the number. A fault of the account, of Meta or of the message itself
would meet the next number too, so it is answered as it is.

An opt-out in the app stops campaigns, not these messages: they are about the customer's own order. A contact switched off by hand
gets none.

## The requests

All need `Authorization: Bearer <ORDER_DISPATCH_KEY>`. Without it they answer 401 `{"error": "Wrong or missing key."}`.
An error in a request answers 400 or 413 with `{"error"}` in words for a developer.

### `POST /api/order-dispatch/send`

`multipart/form-data`:

- `dispatch`: JSON

  | Field | |
  |---|---|
  | `key` | The order system's name for the message: up to 100 letters, digits, `:` `_` `.` `-` |
  | `phones` | The customer's numbers in the order to try them, at most 10. Without a country code the app's own is taken |
  | `way` | `carrier`, `bus`, `vehicle` (the business's own) or `counter` |
  | `mode` | By what the carrier takes it, as it should read when no carrier is named: `Transport`, `Travels`. `Courier` makes the proof a courier receipt |
  | `customer`, `invoiceNo` | |
  | `amount` | A number, in rupees |
  | `dispatchedAt` | ISO time |
  | `transporter`, `biltyNo`, `vehicleNo`, `driver`, `driverPhone`, `collectedBy` | May be left out |

- `invoice`: one file, a PDF or a picture
- `proof`: up to 3 files, each a PDF or a picture (JPEG, PNG, GIF, WebP, AVIF, TIFF), at most 10 MB and 50 million pixels each. A file the
  other system has but cannot read is sent empty: it is left out like any that cannot be opened, and `words` says so

It answers 200 with how the message stands:

```
{"state": "sent", "to": "91...", "delivered": true, "words": "",
 "status": "read", "sentAt": "2026-12-17T08:32:05.120Z", "deliveredAt": "2026-12-17T08:32:07.000Z", "readAt": "2026-12-17T09:15:44.000Z"}
{"state": "failed", "again": false, "numbers": true, "words": "xxxxxx1234: Meta error 131026, \"Message undeliverable\". It wrote to us on 2026-12-27."}
{"state": "waiting", "words": "..."}
```

- `sent`: WhatsApp has it. `words` names the numbers that were refused before, and a proof that was left out; else it is empty.
  `status` is how far it got: `sent` (also while Meta has only taken it), `delivered` or `read`. `sentAt`, `deliveredAt` and `readAt`
  say when, as ISO times, and are null for what has not happened or is not known. A message that was read keeps the time it was
  delivered. `sentAt` is by this server's clock, the other two by Meta's, in whole seconds. A customer who has switched read
  receipts off in WhatsApp stays at `delivered`.
- `failed`: nobody got it. `again`: the same request may work later (a fault of Meta, of the account, or a template waiting for
  approval). `numbers`: every number was refused, so the customer needs another one or has to put this one right. The same
  key may be sent again.
- `waiting`: it is being sent, Meta's answer was lost, or WhatsApp refused it after all and the next number is about to be tried.
  Ask again later with the same key; it is never sent twice.

#### The words

`words` is one line for people. The order system may read what it says of a refusal, so this form is part of the contract:

```
xxxxxx1234: Meta error 131026, "Message undeliverable".
xxxxxx1234 and xxxxxx5678: Meta error 131026, "Message undeliverable".
xxxxxx1234: Meta error 131026, "Message undeliverable". It wrote to us on 2026-12-27.
The WhatsApp account cannot send now. Meta error 131042, "Business eligibility payment issue".
```

- A refusal about the number names it by its last four digits, then Meta's code and, in quotes, Meta's title, with its details
  when they say more. A quote inside them is given as `'`, so Meta's words end at the next `"`. Numbers with the same refusal are
  named together.
- `It wrote to us on <date>.` comes after Meta's words when the inbox has a message from that number: the last day it wrote, by
  the business's clock. It says that the number was on WhatsApp that day and no more, as that may be long ago. Such a number
  stands alone.
- A reason of this app's own has no code: `xxxxxx1234: switched off by hand in the WhatsApp app, under Contacts.`
- Any other fault names no number. One of three sentences comes before Meta's words: `The WhatsApp account cannot send now.`,
  `WhatsApp refused the message.` or `WhatsApp did not take the message.` It reads the same wherever Meta said it: most faults of the
  account are met where a message reads its templates, before anything is sent.
- Meta has an error `0` too. An error without a code has its words alone: `WhatsApp did not take the message: Bad gateway.`
- When Meta gives no answer that can be read (no way there, a timeout, or a web page in its place), and the message cannot have gone:
  `Meta could not be reached from the WhatsApp server.`

The answer comes within about 15 seconds: WhatsApp's first word of the message is waited for, 8 seconds a number and 13 in all. An
order system that stops waiting loses nothing, as it may ask again.

### `POST /api/order-dispatch/status`

`{"keys": ["..."]}`, at most 100. Answers `{"messages": {"<key>": <as above>}}`; a key that is not known is left out. Ask for the
messages that are `sent` and not `delivered`: one of them may have been refused since, and gone to the next number.

### `GET /api/order-dispatch/pdf?key=`

The PDF that went with the message of that key, so that the order system can show it to its own people. Opened with the key like the
others, or by whoever is signed in to the dashboard. With neither it answers 401 `{"error": "Not signed in", "authRequired": true}`.
404 `{"error"}` when there is none: nothing was sent, or Meta no longer has the file (it keeps one for 30 days).
502 `{"error"}` when Meta could not be reached or refused at this moment: ask again later.

### `GET /api/order-dispatch/ping`

`{"phone", "name", "status", "templates": {"<name>": "APPROVED" | "PENDING" | ... | null}}`: the number it sends from, and how each
template stands at Meta (null: not submitted).
