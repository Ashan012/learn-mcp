// Short sales policies for the two sample companies the embed script loads:
// `demo` (the standard policy set) and `acme` (a second company with stricter
// limits). Each document is a short list of numbered rules; each rule becomes
// one passage, so a citation can point at the document and the rule's line.
//
// The texts are plain sentences: they answer the questions people really ask
// (discounts, returns, credit terms), and the two companies differ just
// enough that the same question gets each company's own answer.

export type PolicyDocumentSeed = {
  documentId: string;
  title: string;
  rules: string[];
};

export type PolicySet = {
  name: string;
  documents: PolicyDocumentSeed[];
};

export const STANDARD_POLICY: PolicySet = {
  name: "standard",
  documents: [
    {
      documentId: "discounts",
      title: "Discount Policy",
      rules: [
        "Standard customers receive a discount of up to 10 percent on orders over 50,000 PKR.",
        "New customers may receive a discount of up to 5 percent on their first order.",
        "Discounts above 10 percent require written approval from the sales manager.",
        "Discounts cannot be combined with clearance or promotional prices.",
        "Government and institutional customers receive a fixed discount of 8 percent.",
      ],
    },
    {
      documentId: "returns",
      title: "Returns Policy",
      rules: [
        "Unopened items may be returned within 30 days of delivery with a receipt.",
        "Opened items may be returned within 14 days of delivery only if they are faulty.",
        "Damaged goods must be reported within 3 days of delivery with photos.",
        "Refunds are issued to the original payment method within 7 business days.",
        "Custom-cut or special-order items cannot be returned.",
        "Return delivery charges are paid by the customer unless the item was faulty.",
      ],
    },
    {
      documentId: "credit-terms",
      title: "Credit Terms",
      rules: [
        "Credit invoices are payable within 30 days of the invoice date.",
        "A late payment fee of 2 percent applies to invoices unpaid after 30 days.",
        "New credit accounts are limited to 100,000 PKR until three invoices are paid on time.",
        "Orders on hold credit are shipped only after the overdue balance is cleared.",
        "Early payment within 10 days earns a 1 percent settlement discount.",
      ],
    },
  ],
};

export const STRICT_POLICY: PolicySet = {
  name: "strict",
  documents: [
    {
      documentId: "discounts",
      title: "Discount Policy",
      rules: [
        "Standard customers receive a discount of up to 5 percent on orders over 50,000 PKR.",
        "New customers may receive a discount of up to 3 percent on their first order.",
        "Discounts above 5 percent require written approval from the sales manager.",
        "Discounts cannot be combined with clearance or promotional prices.",
        "Government and institutional customers receive a fixed discount of 4 percent.",
      ],
    },
    {
      documentId: "returns",
      title: "Returns Policy",
      rules: [
        "Unopened items may be returned within 21 days of delivery with a receipt.",
        "Opened items may be returned within 10 days of delivery only if they are faulty.",
        "Damaged goods must be reported within 2 days of delivery with photos.",
        "Refunds are issued to the original payment method within 10 business days.",
        "Custom-cut or special-order items cannot be returned.",
        "Return delivery charges are paid by the customer unless the item was faulty.",
      ],
    },
    {
      documentId: "credit-terms",
      title: "Credit Terms",
      rules: [
        "Credit invoices are payable within 15 days of the invoice date.",
        "A late payment fee of 3 percent applies to invoices unpaid after 15 days.",
        "New credit accounts are limited to 50,000 PKR until three invoices are paid on time.",
        "Orders on hold credit are shipped only after the overdue balance is cleared.",
        "Early payment within 5 days earns a 2 percent settlement discount.",
      ],
    },
  ],
};

export type EmbedTarget = { orgId: string; policy: PolicySet };

/**
 * Which company gets which policy set. With no arguments the script loads the
 * two sample companies. Pass org ids after `--` to load the sets into your
 * own companies instead: the first gets the standard set, the second the
 * stricter one.
 */
export function embedTargets(args: string[]): EmbedTarget[] {
  const orgIds = args.filter((arg) => arg.trim().length > 0);
  if (orgIds.length === 0) {
    return [
      { orgId: "demo", policy: STANDARD_POLICY },
      { orgId: "acme", policy: STRICT_POLICY },
    ];
  }
  return orgIds.map((orgId, index) => ({
    orgId: orgId.trim(),
    policy: index === 0 ? STANDARD_POLICY : STRICT_POLICY,
  }));
}

/** Turns a document seed into the numbered content add_policy_document takes. */
export function documentContent(document: PolicyDocumentSeed): string {
  return document.rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n");
}
