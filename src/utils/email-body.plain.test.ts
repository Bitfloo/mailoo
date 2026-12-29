import type { BodyFormat } from './email-body.js';
import {
  applyBodyFormat,
  applyBodyFormatWithDefaultCap,
  DEFAULT_BODY_MAX_LENGTH,
} from './email-body.js';

describe('applyBodyFormat', () => {
  // A client that renders format="full" as HTML must not load or run markup typed into a plain part.
  it('for full format, escapes markup in the text/plain part it returns', () => {
    const plain = '<script>alert(1)</script><img src="https://evil.example/p.png">';
    expect(applyBodyFormat(plain, '<p>Safe</p>', 'full')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src="https://evil.example/p.png"&gt;',
    );
  });

  it('for full format, escapes an ampersand so encoded markup in the plain part stays text', () => {
    expect(applyBodyFormat('&lt;img src=x&gt; Tom & Jerry', undefined, 'full')).toBe(
      '&amp;lt;img src=x&amp;gt; Tom &amp; Jerry',
    );
  });

  it.each(['text', 'stripped'] as const)(
    'for %s format, returns markup in the plain part as written',
    (format) => {
      const plain = 'Ada <ada@example.com> wrote: a < b & c';
      expect(applyBodyFormat(plain, undefined, format)).toBe(plain);
    },
  );

  // The cap counts the characters a client receives, so it applies to the escaped text.
  it('for full format, caps the escaped plain part, not the part as written', () => {
    const plain = '<'.repeat(150);
    expect(applyBodyFormat(plain, undefined, 'full', 100)).toBe(
      `${'&lt;'.repeat(25)}\n\n… (500 more characters — increase maxLength to read the full body)`,
    );
  });

  it('for full format, applies the default cap to the escaped plain part', () => {
    const plain = '<'.repeat(DEFAULT_BODY_MAX_LENGTH);
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'full')).toBe(
      `${'&lt;'.repeat(DEFAULT_BODY_MAX_LENGTH / 4)}\n\n[Truncated at ${DEFAULT_BODY_MAX_LENGTH} characters — pass a larger maxLength for the complete body]`,
    );
  });

  it('for full format, cuts an ampersand-dense plain part before an entity, not inside one', () => {
    expect(applyBodyFormat('&'.repeat(30), undefined, 'full', 12)).toBe(
      '&amp;&amp;\n\n… (140 more characters — increase maxLength to read the full body)',
    );
  });

  it('for full format, keeps nothing when the cap is shorter than an opening entity', () => {
    expect(applyBodyFormat('> quoted', undefined, 'full', 3)).toBe(
      '\n\n… (11 more characters — increase maxLength to read the full body)',
    );
  });

  it('for full format, cuts the default cap before an entity, not inside one', () => {
    const plain = `a${'&'.repeat(DEFAULT_BODY_MAX_LENGTH / 5)}`;
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'full')).toBe(
      `a${'&amp;'.repeat(DEFAULT_BODY_MAX_LENGTH / 5 - 1)}\n\n[Truncated at ${DEFAULT_BODY_MAX_LENGTH} characters — pass a larger maxLength for the complete body]`,
    );
  });

  // A bare ampersand must not move the cut. In HTML, a split tag still can.
  const BARE_AMPERSAND_BODIES: [string, BodyFormat, string | undefined, string | undefined][] = [
    ['text format', 'text', 'Tom & Jerry '.repeat(20), undefined],
    ['stripped format', 'stripped', 'Tom & Jerry '.repeat(20), undefined],
    ['full format from the HTML part', 'full', undefined, `<p>${'Tom & Jerry '.repeat(20)}</p>`],
  ];
  it.each(BARE_AMPERSAND_BODIES)(
    'for %s, cuts a body with a bare ampersand at exactly maxLength',
    (_case, format, text, html) => {
      const whole = applyBodyFormat(text, html, format);
      expect(applyBodyFormat(text, html, format, 100)).toBe(
        `${whole.slice(0, 100)}\n\n… (${whole.length - 100} more characters — increase maxLength to read the full body)`,
      );
    },
  );

  it('leaves a body exactly DEFAULT_BODY_MAX_LENGTH long without a truncation note', () => {
    const plain = 'x'.repeat(DEFAULT_BODY_MAX_LENGTH);
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'text')).toBe(plain);
  });

  it('for text format, cuts a body with a bare ampersand at exactly the default cap', () => {
    const plain = `Tom & Jerry ${'x'.repeat(DEFAULT_BODY_MAX_LENGTH)}`;
    expect(applyBodyFormatWithDefaultCap(plain, undefined, 'text')).toBe(
      `${plain.slice(0, DEFAULT_BODY_MAX_LENGTH)}\n\n[Truncated at ${DEFAULT_BODY_MAX_LENGTH} characters — pass a larger maxLength for the complete body]`,
    );
  });

  // Every cap that cuts a part mixing all three escaped characters.
  const MIXED_PLAIN = 'a&<b>c&&>';
  const MIXED_ESCAPED = 'a&amp;&lt;b&gt;c&amp;&amp;&gt;';
  it.each(Array.from({ length: MIXED_ESCAPED.length - 1 }, (_, i) => i + 1))(
    'for full format, a cap of %i keeps the longest run of whole escaped characters',
    (cap) => {
      const units = MIXED_ESCAPED.match(/&[a-z]+;|[^&]/g) ?? [];
      let head = '';
      for (const unit of units) {
        if (head.length + unit.length > cap) break;
        head += unit;
      }
      expect(applyBodyFormat(MIXED_PLAIN, undefined, 'full', cap)).toBe(
        `${head}\n\n… (${MIXED_ESCAPED.length - head.length} more characters — increase maxLength to read the full body)`,
      );
    },
  );

  it('for full format, keeps every character of a plain address line', () => {
    expect(applyBodyFormat('Ada <ada@example.com> wrote:\n> a < b', undefined, 'full')).toBe(
      'Ada &lt;ada@example.com&gt; wrote:\n&gt; a &lt; b',
    );
  });

  const campaign =
    'Offer expires 2026-04-01. Terms apply. More details in the full campaign follow-up including eligibility, refund windows, and the activation steps for each recipient.';

  it('truncates the body and reports remaining characters when maxLength is exceeded', () => {
    const bodyText = campaign;
    const maxLength = 100;
    const remaining = bodyText.length - maxLength;
    expect(applyBodyFormat(bodyText, undefined, 'full', maxLength)).toBe(
      `${bodyText.slice(0, maxLength)}\n\n… (${remaining} more characters — increase maxLength to read the full body)`,
    );
  });

  it('leaves the body intact when its length equals maxLength', () => {
    const maxLength = 100;
    const bodyText = campaign.slice(0, maxLength);
    expect(applyBodyFormat(bodyText, undefined, 'full', maxLength)).toBe(bodyText);
  });

  it('leaves the body intact when maxLength is not positive', () => {
    const bodyText = campaign;
    expect(applyBodyFormat(bodyText, undefined, 'full', 0)).toBe(bodyText);
  });

  it('caps at 20,000 characters by default in applyBodyFormatWithDefaultCap when maxLength is omitted', () => {
    const huge = 'X'.repeat(DEFAULT_BODY_MAX_LENGTH + 500);
    const out = applyBodyFormatWithDefaultCap(huge, undefined, 'text');
    expect(out).toBe(
      `${'X'.repeat(DEFAULT_BODY_MAX_LENGTH)}\n\n[Truncated at 20000 characters — pass a larger maxLength for the complete body]`,
    );
  });

  // The notice once offered format="full" as a way out, and a client that took it got the same cut.
  it('caps format="full" the same way when maxLength is omitted', () => {
    const huge = 'X'.repeat(DEFAULT_BODY_MAX_LENGTH + 500);
    expect(applyBodyFormatWithDefaultCap(huge, undefined, 'full')).toBe(
      applyBodyFormatWithDefaultCap(huge, undefined, 'text'),
    );
  });
});
