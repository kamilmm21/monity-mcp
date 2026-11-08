// Keep in sync with the server's supervisor contract.
import { z } from 'zod';

// Provider metadata belongs to the supervisor, never to the replay contract.
export const supervisorPolicySchema = z
  .object({
    provider: z.string().trim().min(1).max(80).default('openai'),
    model: z.string().trim().min(1).max(120).default('gpt-6-astra'),
    allowActions: z.boolean().default(true),
    allowWait: z.boolean().default(true),
    allowDeviceSessions: z.boolean().default(false),
    approvedProxies: z
      .array(z.string().regex(/^(none|[a-z]{2})$/))
      .max(12)
      .default([]),
    maxAttempts: z.number().int().min(1).max(5).default(3),
  })
  .strict();
export type SupervisorPolicy = z.infer<typeof supervisorPolicySchema>;

const locator = z
  .object({
    kind: z.enum(['css', 'xpath', 'text', 'role']),
    value: z.string().min(1).max(1000),
    name: z.string().min(1).max(300).optional(),
  })
  .strict()
  .refine(
    (x) => x.kind !== 'role' || !!x.name,
    'Role requires an exact accessible name',
  );
export const cachedActionSchema = z.union([
  z
    .object({
      type: z.literal('CLICK'),
      locators: z.array(locator).min(1).max(4),
      scope: z.string().min(1).max(500).optional(),
      expectedText: z.string().min(1).max(300).optional(),
    })
    .strict(),
  z
    .object({ type: z.literal('WAIT'), value: z.number().min(0.1).max(30) })
    .strict(),
]);
export const repairSchema = z
  .object({
    // Edits preserve unrelated actions (including credentials and manual steps).
    actionEdits: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(100),
            action: cachedActionSchema,
          })
          .strict(),
      )
      .max(20)
      .optional(),
    sourceId: z.string().min(1).max(150).optional(),
    cachedActions: z.array(cachedActionSchema).min(1).max(20).optional(),
    waitSeconds: z.number().int().min(0).max(30).optional(),
    waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
    proxy: z
      .string()
      .regex(/^(none|[a-z]{2})$/)
      .optional(),
    // A concrete invariant established from the task's goal, not "page loaded".
    expectedText: z.string().trim().min(3).max(500),
    expectPdf: z.boolean().optional(),
    deviceId: z.number().int().positive().optional(),
    cacheAiSetup: z.boolean().optional(),
  })
  .strict();
export type Repair = z.infer<typeof repairSchema>;
