import { z } from 'zod';

const stringOrStringArray = z
  .union([z.string().max(320), z.array(z.string().max(320)).max(25)])
  .optional();

export const capiUserDataSchema = z
  .object({
    em: stringOrStringArray,
    ph: stringOrStringArray,
    fn: stringOrStringArray,
    ln: stringOrStringArray,
    ct: stringOrStringArray,
    st: stringOrStringArray,
    zp: stringOrStringArray,
    country: stringOrStringArray,
    external_id: stringOrStringArray,
    client_ip_address: z.string().trim().optional(),
    client_user_agent: z.string().trim().optional(),
    fbp: z.string().trim().optional(),
    fbc: z.string().trim().optional(),
    lead_id: z.union([z.string(), z.number().finite()]).optional(),
  })
  .strict();

export const orderEvidenceSchema = z.object({
  orderId: z.string().trim().min(1).max(128),
  currency: z.string().trim().length(3).toUpperCase(),
  value: z.number().nonnegative(),
  items: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(128),
        quantity: z.number().int().positive(),
        itemPrice: z.number().nonnegative(),
      })
    )
    .min(1),
  termsVersion: z.string().trim().max(64).optional(),
  mandateId: z.string().trim().max(128).optional(),
});

export const offlineConversionSchema = z
  .object({
    pixelId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{3,40}$/, 'Invalid pixelId format.'),
    eventName: z.string().trim().min(1).max(64),
    eventId: z.string().trim().min(1).max(128),
    eventTime: z.number().int().positive().optional(),
    actionSource: z
      .enum(['system_generated', 'website', 'physical_store', 'phone_call', 'chat', 'other'])
      .default('system_generated'),
    eventSourceUrl: z
      .string()
      .trim()
      .url()
      .max(2000)
      .refine((val) => {
        try {
          const parsed = new URL(val);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, 'eventSourceUrl must use http:// or https://.')
      .optional(),
    consentGranted: z.boolean().default(true),
    userData: capiUserDataSchema,
    customData: z
      .object({
        value: z.number().nonnegative().optional(),
        currency: z.string().trim().length(3).toUpperCase().optional(),
        orderId: z.string().trim().max(128).optional(),
        leadStatus: z.string().trim().max(64).optional(),
      })
      .catchall(z.unknown())
      .optional(),
    orderEvidence: orderEvidenceSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.actionSource === 'website' && !data.eventSourceUrl) {
      ctx.addIssue({
        code: 'custom',
        path: ['eventSourceUrl'],
        message: 'eventSourceUrl is required when actionSource is website.',
      });
    }
  });

export const emqEvaluateSchema = z.object({
  userData: capiUserDataSchema,
});

export const snippetGeneratorSchema = z
  .object({
    pixelId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{3,40}$/, 'Invalid pixelId format.'),
    mode: z.enum(['SITE', 'GTM']).default('SITE'),
    gtmContainerId: z
      .string()
      .trim()
      .regex(/^GTM-[A-Z0-9]{4,12}$/, 'Invalid gtmContainerId format (expected GTM-XXXXXXX).')
      .optional(),
    capiEndpointUrl: z
      .string()
      .trim()
      .max(500)
      .refine((val) => !/[<>]/.test(val) && !/[\x00-\x1f\x7f]/.test(val), 'Invalid characters in URL.')
      .refine((val) => {
        try {
          const parsed = new URL(val);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, 'capiEndpointUrl must be a valid http:// or https:// URL.'),
  })
  .superRefine((data, ctx) => {
    if (data.mode === 'GTM' && !data.gtmContainerId) {
      ctx.addIssue({
        code: 'custom',
        path: ['gtmContainerId'],
        message: 'gtmContainerId is required when mode is GTM.',
      });
    }
  });
