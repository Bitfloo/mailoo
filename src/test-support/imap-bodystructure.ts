/** BODYSTRUCTURE trees for the ImapService attachment and calendar suites. */

/**
 * Measured, not derived: for every n in 1..20000, decodedBase64Size(S) - n is in -1..2
 * when S is the 76-column CRLF-wrapped length without a trailing CRLF (what nodemailer
 * writes) and in 0..3 with one. 3 is the widest observed error and no wider: n = 1 with
 * a trailing CRLF gives S = 6, which rounds to 4 (error 3) but would ceil to 5.
 */
export const BASE64_SIZE_TOLERANCE_BYTES = 3;

/** An attachment node as imapflow parses it from GreenMail BODYSTRUCTURE. */
export function attachmentNode(part: string, name: string, overrides: object = {}) {
  return {
    part,
    type: 'text/plain',
    parameters: { name },
    encoding: 'base64',
    size: 16,
    lineCount: 1,
    disposition: 'attachment',
    dispositionParameters: { filename: name },
    ...overrides,
  };
}

/** BODYSTRUCTURE GreenMail returns for a text body (part 1) followed by these attachments. */
export function mixedStructure(...attachments: object[]) {
  return {
    childNodes: [
      {
        part: '1',
        type: 'text/plain',
        parameters: { charset: 'utf-8' },
        encoding: '7bit',
        size: 28,
        lineCount: 1,
      },
      ...attachments,
    ],
    type: 'multipart/mixed',
    parameters: { boundary: '--_NmP-97144f485bd10a4e-Part_1' },
  };
}

/** BODYSTRUCTURE GreenMail returns for a text body plus two attachments (parts 2 and 3). */
export function twinAttachmentStructure(filename: string, secondFilename = filename) {
  return mixedStructure(attachmentNode('2', filename), attachmentNode('3', secondFilename));
}

/** The same structure with imapflow's part numbers removed at every depth. */
export function withoutPartNumbers(node: object): object {
  const { childNodes, ...fields } = node as { childNodes?: object[]; part?: string };
  delete fields.part;
  return childNodes ? { ...fields, childNodes: childNodes.map(withoutPartNumbers) } : fields;
}

/** A message whose whole body is one attachment: imapflow gives its root no part number. */
export const singlePartAttachment = {
  type: 'application/pdf',
  parameters: { name: 'a.pdf' },
  encoding: 'base64',
  size: 16,
  disposition: 'attachment',
  dispositionParameters: { filename: 'a.pdf' },
};

/** `depth` multipart/mixed containers around `leaf`, built without recursion. */
export function nestedInMultipart(depth: number, leaf: object): object {
  let node: object = leaf;
  for (let level = 0; level < depth; level += 1) {
    node = { type: 'multipart/mixed', childNodes: [node] };
  }
  return node;
}

/**
 * The message/rfc822 wrapper sits `depth` levels down inside multipart/mixed containers.
 * Its `body` sits one level deeper and can itself be multipart.
 */
export function embeddedAtDepth(depth: number, part: string, body: object): object {
  return nestedInMultipart(depth, {
    type: 'message/rfc822',
    part,
    childNodes: [body],
  });
}

/**
 * `levels` message/rfc822 parts one inside the other, each holding a multipart/mixed whose
 * only child is the next message, and `leaf` inside the innermost; built without recursion.
 */
export function forwardedChain(levels: number, leaf: object): object {
  let node: object = leaf;
  for (let level = 0; level < levels; level += 1) {
    node = {
      type: 'message/rfc822',
      part: '1',
      childNodes: [{ type: 'multipart/mixed', part: '1', childNodes: [node] }],
    };
  }
  return { type: 'multipart/mixed', childNodes: [node] };
}
