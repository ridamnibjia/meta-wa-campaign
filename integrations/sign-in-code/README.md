# Sign-in code

An add-on for a business whose own system lets its people sign in with a one-time code on WhatsApp. That system makes the
code, keeps it and checks it; this add-on only sends it, with a template of Meta's category Authentication.

Everything about this connection is in this folder. Without `SIGN_IN_CODE_KEY` in `.env` nothing here is loaded and no
route exists. It has no packages of its own.

| File | What it does |
|---|---|
| `index.js` | The two requests below |
| `send.js` | One code to one number, and how many an hour |
| `template.js`, `submit.js` | The template, and what submits it to Meta |
| `test.js` | The tests: `npm test --prefix integrations/sign-in-code`. They reach no network and need no `.env` |

## What it promises

- **The code is kept nowhere.** The chat says that a sign-in code was sent, not which one. The log and the answers never name it.
- **Only a code goes out.** `code` is 4 to 8 digits, so the key cannot be used to write to people.
- **A limit of its own.** At most 10 codes an hour to one number and 100 in all. The other system should be stricter; this one
  holds when the key is in the wrong hands.
- **Meta's own error.** A refusal is answered with Meta's code and exact words, a quote inside them given as `'`, and no guess at the
  cause: Meta has one error, `131026`, for several.

## Switch it on

1. Add to the app's `.env`: `SIGN_IN_CODE_KEY=`, 32 characters or more, the same in the other system (`openssl rand -hex 32`).
   Give it a key of its own, not that of another add-on.
2. Submit the template: `node integrations/sign-in-code/submit.js --submit`. Without `--submit` it only shows how it stands.
   Meta writes the words itself: "123456 is your verification code. For your security, do not share this code. This code
   expires in 5 minutes.", with a button that copies the code.
3. Restart the app. Its log says `Add-on sign-in-code is on.`

The other system must stop taking a code after 5 minutes: that is what the message says.

## The requests

Both need `Authorization: Bearer <SIGN_IN_CODE_KEY>`; without it they answer 401. A mistake in a request answers 400 and too
many codes 429, each with `{"error"}` in words.

### `POST /api/sign-in-code/send`

JSON `{"to": "+91 ...", "code": "408162"}`. It answers 200 within about 6 seconds:

```
{"state": "sent", "words": ""}
{"state": "failed", "number": true, "words": "xxxxxx1234: Meta error 131026, \"Message undeliverable\"."}
{"state": "unsure", "words": "WhatsApp gave no answer. The code may still arrive."}
```

- `sent`: WhatsApp took it and did not refuse the number in the first seconds.
- `failed`: nobody got it. `number`: it is about the number; else it is a fault of the template, the account or Meta.
- `unsure`: Meta's answer was lost.

### `GET /api/sign-in-code/ping`

`{"phone", "name", "status", "template": "APPROVED" | "PENDING" | ... | null}`: the number it sends from, and how the template
stands at Meta (null: not submitted).
