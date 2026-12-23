'use strict';
// The one template of this add-on. Meta writes the words of a code template itself: "123456 is your verification code. For your security, do not share this code."
const NAME = 'sign_in_code';
const LANGUAGE = 'en';
const MINUTES = 5;   // how long the other system takes the code: Meta says it under the message, and stops trying to deliver it after that

const PAYLOAD = {
  name: NAME, language: LANGUAGE, category: 'AUTHENTICATION', message_send_ttl_seconds: MINUTES * 60,
  components: [
    { type: 'BODY', add_security_recommendation: true },
    { type: 'FOOTER', code_expiration_minutes: MINUTES },
    { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copy code' }] },
  ],
};

module.exports = { NAME, LANGUAGE, MINUTES, PAYLOAD };
