import { eq } from "drizzle-orm";
import { db } from "./db";
import { rolesTable } from "./db/schema";
import { ClassificationSchema } from "./schema";
import { sendEmail } from "./email/send-email";

export async function applyJobUsingEmail(
  email: string,
  classification: ClassificationSchema,
) {
  const [role] = await db
    .select()
    .from(rolesTable)
    .where(eq(rolesTable.slug, classification.recommendedRole))
    .limit(1);

  // A configured but missing file makes the send fail, rather than quietly
  // applying without the resume.
  const resumePath = process.env.RESUME_PATH;

  const res = await sendEmail({
    to: email,
    text: role.email_template,
    subject: role.email_subject,
    attachments: resumePath ? [{ path: resumePath }] : undefined,
  });

  return res;
}
