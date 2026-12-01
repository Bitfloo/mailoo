import { applyBodyFormat } from './email-body.js';

describe('applyBodyFormat', () => {
  it('for full format, removes a spaced event handler', () => {
    const body = applyBodyFormat(undefined, '<p class="x" onerror="alert(1)">Hi</p>', 'full');
    expect(body.toLowerCase()).not.toContain('onerror');
    expect(body).toBe('<p class="x">Hi</p>');
  });

  it('for full format, removes an event handler glued to the previous attribute', () => {
    const doubled = applyBodyFormat(
      undefined,
      '<p class="x" onerror="a"onerror=alert(1)>Hi</p>',
      'full',
    );
    expect(doubled.toLowerCase()).not.toContain('onerror');
    expect(doubled).toBe('<p class="x">Hi</p>');

    const glued = applyBodyFormat(undefined, '<p class="x"onerror=alert(1)>Hi</p>', 'full');
    expect(glued.toLowerCase()).not.toContain('onerror');
    expect(glued).toBe('<p class="x">Hi</p>');

    const quoted = applyBodyFormat(undefined, "<p class='x'onclick='alert(1)'>Hi</p>", 'full');
    expect(quoted.toLowerCase()).not.toContain('onclick');
    expect(quoted).toBe("<p class='x'>Hi</p>");
  });

  it('for full format, keeps an https link and drops a javascript link', () => {
    expect(applyBodyFormat(undefined, '<a href="https://example.com/only">docs</a>', 'full')).toBe(
      '<a href="https://example.com/only">docs</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="mailto:a@example.com">mail</a>', 'full')).toBe(
      '<a href="mailto:a@example.com">mail</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="javascript:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
  });

  it('for full format, keeps the letters on in attribute values and text', () => {
    const html = '<p title="only once">one ongoing note</p>';
    expect(applyBodyFormat(undefined, html, 'full')).toBe(html);
    const value = '<p title="say onerror=alert(1)">still here</p>';
    expect(applyBodyFormat(undefined, value, 'full')).toBe(value);
  });

  it('for full format, removes a handler or javascript URL separated by a slash', () => {
    expect(applyBodyFormat(undefined, '<p/onclick=alert(1)>Hi</p>', 'full')).toBe('<p>Hi</p>');
    expect(applyBodyFormat(undefined, '<a/href="javascript:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a/href="https://example.com">x</a>', 'full')).toBe(
      '<a href="https://example.com">x</a>',
    );
  });

  it('for full format, removes an event handler whose name is entity-encoded', () => {
    expect(applyBodyFormat(undefined, '<p on&#99;lick="alert(1)">Hi</p>', 'full')).toBe(
      '<p>Hi</p>',
    );
    expect(applyBodyFormat(undefined, '<p on&#x63;lick="alert(1)">Hi</p>', 'full')).toBe(
      '<p>Hi</p>',
    );
    expect(applyBodyFormat(undefined, '<p on&#X43;lick="alert(1)">Hi</p>', 'full')).toBe(
      '<p>Hi</p>',
    );
    expect(applyBodyFormat(undefined, '<a href="&#106;avascript:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="&#x6A;avascript:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
  });

  it('for full format, removes an event handler with an invalid reference inside its name', () => {
    expect(applyBodyFormat(undefined, '<p on&#0click="alert(1)">Hi</p>', 'full')).toBe('<p>Hi</p>');
  });

  it('for full format, removes an event handler with a surrogate reference inside its name', () => {
    expect(applyBodyFormat(undefined, '<p on&#55296click="alert(1)">Hi</p>', 'full')).toBe(
      '<p>Hi</p>',
    );
  });

  it('for full format, keeps an attribute whose name holds the highest valid code point', () => {
    const html = '<p on&#1114111click="x">Hi</p>';
    expect(applyBodyFormat(undefined, html, 'full')).toBe(html);
  });

  it('for full format, decodes a numeric reference that has no semicolon', () => {
    expect(applyBodyFormat(undefined, '<p on&#99lick="alert(1)">Hi</p>', 'full')).toBe('<p>Hi</p>');
    expect(applyBodyFormat(undefined, '<p/on&#99lick=alert(1)>Hi</p>', 'full')).toBe('<p>Hi</p>');
    expect(applyBodyFormat(undefined, '<a h&#114ef="javascript:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(
      applyBodyFormat(
        undefined,
        '<p st&#121le="background:url(javascript:alert(1))">Hi</p>',
        'full',
      ),
    ).toBe('<p>Hi</p>');
    expect(applyBodyFormat(undefined, '<p on&amp;#99;lick="alert(1)">Hi</p>', 'full')).toBe(
      '<p>Hi</p>',
    );
  });

  it('for full format, removes handlers with no space, mixed case, or a newline in the tag', () => {
    expect(applyBodyFormat(undefined, '<p OnClIcK="alert(1)">Hi</p>', 'full')).toBe('<p>Hi</p>');
    expect(applyBodyFormat(undefined, '<p\nclass="x"\nonclick="alert(1)">Hi</p>', 'full')).toBe(
      '<p\nclass="x">Hi</p>',
    );
    expect(applyBodyFormat(undefined, '<p onclick>Hi</p>', 'full')).toBe('<p>Hi</p>');
    expect(
      applyBodyFormat(
        undefined,
        '<p class="x" onclick="alert(1)" data-id="y" onmouseover="alert(2)">Hi</p>',
        'full',
      ),
    ).toBe('<p class="x" data-id="y">Hi</p>');
    expect(applyBodyFormat(undefined, '<p ononclick="alert(1)">Hi</p>', 'full')).toBe('<p>Hi</p>');
  });

  it('for full format, drops javascript and data URLs and keeps https and mailto', () => {
    expect(applyBodyFormat(undefined, '<a href="HTTPS://example.com/a?b=1">x</a>', 'full')).toBe(
      '<a href="HTTPS://example.com/a?b=1">x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="Mailto:a@example.com">x</a>', 'full')).toBe(
      '<a href="Mailto:a@example.com">x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="JaVaScRiPt:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="data:text/html,x">x</a>', 'full')).toBe('<a>x</a>');
    expect(applyBodyFormat(undefined, '<a href="vbscript:msgbox(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a href="java&#10;script:alert(1)">x</a>', 'full')).toBe(
      '<a>x</a>',
    );
    expect(applyBodyFormat(undefined, '<a/href=https://example.com/docs>x</a>', 'full')).toBe(
      '<a href=https://example.com/docs>x</a>',
    );
    expect(applyBodyFormat(undefined, `<a href="https://example.com/?q='z'">x</a>`, 'full')).toBe(
      `<a href="https://example.com/?q='z'">x</a>`,
    );
    expect(applyBodyFormat(undefined, `<a href='https://example.com/?q="z"'>x</a>`, 'full')).toBe(
      `<a href='https://example.com/?q="z"'>x</a>`,
    );
  });

  it.each([
    ['<button formaction="javascript:alert(1)">go</button>', '<button>go</button>'],
    [
      '<button FORMACTION="JAVASCRIPT:alert(1)" class="x">go</button>',
      '<button class="x">go</button>',
    ],
    ['<button formaction="https://example.com/go">go</button>', '<button>go</button>'],
    ['<input formaction="javascript:alert(1)">', '<input>'],
  ])('for full format, removes the formaction in %s', (html, expected) => {
    expect(applyBodyFormat(undefined, html, 'full')).toBe(expected);
  });

  it('for full format, removes a style expression', () => {
    expect(
      applyBodyFormat(undefined, '<p style="background:url(javascript:alert(1))">Hi</p>', 'full'),
    ).toBe('<p>Hi</p>');
    expect(applyBodyFormat(undefined, '<p style="width:expression(alert(1))">Hi</p>', 'full')).toBe(
      '<p>Hi</p>',
    );
  });

  it('for full format, leaves safe markup intact and drops a tag that never closes', () => {
    expect(applyBodyFormat(undefined, '<p class="note"><strong>Hi</strong></p>', 'full')).toBe(
      '<p class="note"><strong>Hi</strong></p>',
    );
    expect(applyBodyFormat(undefined, '<input disabled>', 'full')).toBe('<input disabled>');
    expect(applyBodyFormat(undefined, 'Hi <p onclick=alert(1)', 'full')).not.toContain('onclick');
    expect(applyBodyFormat(undefined, 'Hi <p onclick=alert(1)', 'full')).not.toContain('alert');
  });

  it('for full format, still strips a style attribute', () => {
    expect(applyBodyFormat(undefined, '<p class="x" style="color:red">Hi</p>', 'full')).toBe(
      '<p class="x">Hi</p>',
    );
  });
});

describe('applyBodyFormat full format, attributes that fetch a remote resource', () => {
  // A client that renders format="full" as HTML loads these without a click, or on a click
  // for ping and formaction. An https value is no safer than any other here.
  it.each([
    [
      'input type=image src',
      '<input type="image" src="https://evil.example/p.png">',
      '<input type="image">',
    ],
    ['td background', '<td background="https://evil.example/bg.png">x</td>', '<td>x</td>'],
    [
      'table background',
      '<table background="https://evil.example/bg.png" class="t">',
      '<table class="t">',
    ],
    ['body background', '<body background="https://evil.example/bg.png">', '<body>'],
    [
      'a ping',
      '<a href="https://example.com/" ping="https://evil.example/t">x</a>',
      '<a href="https://example.com/">x</a>',
    ],
    ['a video tag with its poster', '<video poster="https://evil.example/p.png"></video>', ''],
    ['poster on a kept tag', '<div poster="https://evil.example/p.png">x</div>', '<div>x</div>'],
    ['srcset', '<span srcset="https://evil.example/a.png 1x">x</span>', '<span>x</span>'],
    ['lowsrc', '<input type="image" lowsrc="https://evil.example/p.png">', '<input type="image">'],
    ['dynsrc', '<input type="image" dynsrc="https://evil.example/v.avi">', '<input type="image">'],
    [
      'https formaction',
      '<button formaction="https://evil.example/go">go</button>',
      '<button>go</button>',
    ],
    ['xlink:href', '<a xlink:href="https://evil.example/x">x</a>', '<a>x</a>'],
    ['https action', '<isindex action="https://evil.example/q">', '<isindex>'],
    ['object-style data', '<span data="https://evil.example/x">x</span>', '<span>x</span>'],
    ['codebase', '<span codebase="https://evil.example/">x</span>', '<span>x</span>'],
    ['imagesrcset', '<span imagesrcset="https://evil.example/a.png 1x">x</span>', '<span>x</span>'],
    ['manifest', '<html manifest="https://evil.example/app.appcache">', '<html>'],
  ])('drops %s', (_vector, html, expected) => {
    expect(applyBodyFormat(undefined, html, 'full')).toBe(expected);
  });

  // Every fetching name crossed with every way its value can be written: none of them may survive.
  const FETCH_NAMES = [
    'src',
    'srcset',
    'lowsrc',
    'dynsrc',
    'background',
    'poster',
    'ping',
    'action',
    'formaction',
    'xlink:href',
    'data',
    'codebase',
    'imagesrcset',
    'manifest',
  ];
  const VALUE_FORMS: [string, string][] = [
    ['an https URL', '="https://evil.example/a"'],
    ['an http URL', '="http://evil.example/a"'],
    ['a mailto URL', '="mailto:a@evil.example"'],
    ['a javascript URL', '="javascript:alert(1)"'],
    ['a data URL', '="data:image/png;base64,AAAA"'],
    ['a protocol-relative URL', '="//evil.example/a"'],
    ['a root-relative path', '="/a.png"'],
    ['a relative path', '="a.png"'],
    ['an empty value', '=""'],
    ['a space-padded https URL', '=" https://evil.example/a "'],
    ['an entity-encoded https URL', '="&#104;ttps://evil.example/a"'],
    ['an unquoted https URL', '=https://evil.example/a'],
    ['a single-quoted https URL', "='https://evil.example/a'"],
    ['no value', ''],
  ];
  const NAME_FORMS: [string, (name: string) => string][] = [
    ['as written', (name) => name],
    ['in upper case', (name) => name.toUpperCase()],
    ['with its first letter entity-encoded', (name) => `&#${name.codePointAt(0)};${name.slice(1)}`],
    [
      'with its first letter entity-encoded without a semicolon',
      (name) => `&#${name.codePointAt(0)}${name.slice(1)}`,
    ],
    [
      'with its first letter entity-encoded twice',
      (name) => `&amp;#${name.codePointAt(0)};${name.slice(1)}`,
    ],
    // One decoding pass reads &amp; and then &#NNN;, so a third layer needs a second pass.
    [
      'with its first letter entity-encoded three times',
      (name) => `&amp;amp;#${name.codePointAt(0)};${name.slice(1)}`,
    ],
    // Four layers take all MAX_DECODE_PASSES (3) passes.
    [
      'with its first letter entity-encoded four times',
      (name) => `&amp;amp;amp;#${name.codePointAt(0)};${name.slice(1)}`,
    ],
  ];
  it.each(
    FETCH_NAMES.flatMap((name) =>
      NAME_FORMS.flatMap(([nameForm, spell]) =>
        VALUE_FORMS.map(([valueForm, value]) => [
          name,
          nameForm,
          valueForm,
          `${spell(name)}${value}`,
        ]),
      ),
    ),
  )('drops %s %s with %s', (_name, _nameForm, _valueForm, attribute) => {
    expect(
      applyBodyFormat(undefined, `<span class="k" ${attribute} title="t">x</span>`, 'full'),
    ).toBe('<span class="k" title="t">x</span>');
  });

  // Decoding stops after MAX_DECODE_PASSES (3) passes, so a fifth layer is left as text. No HTML
  // parser decodes references in an attribute name, so the name it leaves is not a fetching one.
  it.each(FETCH_NAMES)('leaves %s behind five layers of encoding as written', (name) => {
    const html = `<span class="k" &amp;amp;amp;amp;#${name.codePointAt(0)};${name.slice(1)}="https://evil.example/a" title="t">x</span>`;
    expect(applyBodyFormat(undefined, html, 'full')).toBe(html);
  });

  // Each value is written with its quotes, as it appears after the equals sign.
  const HREF_KEPT: [string, string][] = [
    ['an https URL', '"https://example.com/"'],
    ['an http URL', '"http://example.com/"'],
    ['a mailto URL', '"mailto:a@example.com"'],
    ['an upper-case scheme', '"HTTPS://example.com/"'],
    ['a space-padded https URL', '" https://example.com/ "'],
    ['an entity-encoded https scheme', '"&#104;ttps://example.com/"'],
    ['an https scheme entity-encoded without a semicolon', '"&#104ttps://example.com/"'],
    ['an https scheme as a hex reference', '"&#x68;ttps://example.com/"'],
    ['an https scheme as an upper-case hex reference', '"&#X68;ttps://example.com/"'],
    [
      'an https URL whose colon is a hex reference with a letter digit',
      '"https&#x3a;//example.com/"',
    ],
    ['an https URL padded with a tab and a newline', '"\thttps://example.com/\n"'],
    ['an https URL after a tab written as a numeric reference', '"&#9;https://example.com/"'],
    ['an https URL after a space written as a numeric reference', '"&#32;https://example.com/"'],
    ['an https URL after a control character and a space', '"&#1; https://example.com/"'],
  ];
  const HREF_DROPPED: [string, string][] = [
    // A browser decodes an attribute value once, so these read as relative URLs, not https.
    ['an https scheme behind a second encoding layer', '"&amp;#104;ttps://evil.example/"'],
    ['an https scheme behind a third encoding layer', '"&amp;amp;#104;ttps://evil.example/"'],
    ['an https scheme behind a numeric second layer', '"&#38;#104;ttps://evil.example/"'],
    ['an https scheme behind a hex second layer', '"&#x26;#x68;ttps://evil.example/"'],
    ['an https URL after a non-breaking space', '"\u00a0https://evil.example/"'],
    ['an https URL after a named non-breaking space', '"&nbsp;https://evil.example/"'],
    ['an https URL after an exclamation mark', '"!https://evil.example/"'],
    // A browser reads an invalid numeric reference as U+FFFD, which a URL parser keeps.
    ['an https URL after a null reference', '"&#0;https://evil.example/"'],
    ['an https URL after a surrogate reference', '"&#xD800;https://evil.example/"'],
    ['an https URL after an out-of-range reference', '"&#x110000;https://evil.example/"'],
    ['a javascript URL', '"javascript:alert(1)"'],
    ['a mixed-case javascript URL', '"JaVaScRiPt:alert(1)"'],
    [
      'a javascript URL that names an https URL later',
      '"javascript:location=\'https://evil.example/\'"',
    ],
    ['a data URL', '"data:text/html,x"'],
    ['a vbscript URL', '"vbscript:msgbox(1)"'],
    ['a protocol-relative URL', '"//evil.example/a"'],
    ['a root-relative path', '"/local"'],
    ['a relative path', '"local.html"'],
    ['an empty value', '""'],
  ];
  const HREF_SPELLINGS = [
    'href',
    'HREF',
    '&#104;ref',
    '&#104ref',
    '&amp;#104;ref',
    '&amp;amp;#104;ref',
    '&amp;amp;amp;#104;ref',
  ];

  it.each(HREF_SPELLINGS.flatMap((name) => HREF_KEPT.map(([form, value]) => [name, form, value])))(
    'keeps %s with %s',
    (name, _form, value) => {
      const html = `<a ${name}=${value}>x</a>`;
      expect(applyBodyFormat(undefined, html, 'full')).toBe(html);
    },
  );

  it.each(
    HREF_SPELLINGS.flatMap((name) => HREF_DROPPED.map(([form, value]) => [name, form, value])),
  )('drops %s with %s', (name, _form, value) => {
    expect(applyBodyFormat(undefined, `<a ${name}=${value}>x</a>`, 'full')).toBe('<a>x</a>');
  });

  it('drops an image tag, which an HTML parser reads as img', () => {
    expect(
      applyBodyFormat(
        undefined,
        '<p>Hi</p><image src="https://evil.example/p.png"><p>After</p>',
        'full',
      ),
    ).toBe('<p>Hi</p><p>After</p>');
  });

  it.each([
    ['data-src', '<td data-src="https://example.com/a.png">x</td>'],
    ['a title that quotes background', '<td title="background=https://example.com/b.png">x</td>'],
    ['data-href with a relative value', '<a data-href="/local">x</a>'],
    ['an href with no value', '<a href>x</a>'],
    ['hreflang', '<a href="https://example.com/" hreflang="en">x</a>'],
  ])('keeps %s', (_case, html) => {
    expect(applyBodyFormat(undefined, html, 'full')).toBe(html);
  });
});
