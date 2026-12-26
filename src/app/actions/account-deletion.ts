'use server';

import mongoose from 'mongoose';
import { cookies } from 'next/headers';
import bcrypt from 'bcryptjs';
import User from '@/models/User';
import Enrollment from '@/models/Enrollment';
import Classroom from '@/models/Classroom';
import PlacementProfile from '@/models/PlacementProfile';
import PlacementApplication from '@/models/PlacementApplication';
import Feedback from '@/models/Feedback';
import Submission from '@/models/Submission';
import Attempt from '@/models/Attempt';
import Complaint from '@/models/Complaint';
import Course from '@/models/Course';
import { logger } from '@/lib/logger';
import { recordErasureInLedger } from '@/lib/erasure-ledger';
import { createAction, ActionResponse } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';
import { z } from 'zod';

const DeleteAccountSchema = z
  .object({
    password: z.string().optional(),
    confirmEmail: z.string().email().optional(),
  })
  .strict();

function extractCloudinaryPublicId(url?: string | null): string | null {
  if (!url || !url.includes('res.cloudinary.com')) return null;
  const match = url.match(/\/(?:upload|private|authenticated)\/(?:v\d+\/)?(.+?)(?:\.[^.?]+)?(?:\?|$)/);
  return match ? match[1] : null;
}

async function bestEffortDestroyCloudinary(url?: string | null) {
  const publicId = extractCloudinaryPublicId(url);
  if (!publicId) return;
  try {
    const { v2: cloudinary } = await import('cloudinary');
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME || process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });
    await cloudinary.uploader.destroy(publicId);
  } catch (err: any) {
    logger.warn('Failed to destroy Cloudinary asset during account erasure', {
      publicId,
      error: err?.message,
    });
  }
}

export async function purgeUserRecordsFromDb(userId: string) {
  const anonymizedId = new mongoose.Types.ObjectId();

  const submissions = await Submission.find({ student: userId }).lean();
  const deletedProfile = await PlacementProfile.findOneAndDelete({ student: userId });
  if (deletedProfile && (deletedProfile as any).resumeUrl) {
    await bestEffortDestroyCloudinary((deletedProfile as any).resumeUrl);
  }
  for (const sub of submissions as any[]) {
    if (sub.fileUrl) {
      await bestEffortDestroyCloudinary(sub.fileUrl);
    }
  }

  await Promise.all([
    Enrollment.deleteMany({ student: userId }),
    Classroom.updateMany({ students: userId }, { $pull: { students: userId } }),
    PlacementApplication.deleteMany({ student: userId }),
    Feedback.deleteMany({ student: userId }),
    Submission.deleteMany({ student: userId }),
    Attempt.updateMany({ student: userId }, { $set: { student: anonymizedId } }),
    Complaint.updateMany(
      { student: userId },
      { $set: { student: anonymizedId, studentName: 'DELETED USER', isAnonymous: true } }
    ),
    Course.updateMany({ faculty: userId }, { $unset: { faculty: 1 } }),
  ]);

  await User.findByIdAndDelete(userId);
}

/**
 * Executes GDPR Article 17 (Right to Erasure / Delete Account) with re-authentication:
 * 1. Re-authenticates the user.
 * 2. Persists keyed-HMAC entry to the durable erasure ledger BEFORE deleting anything.
 *    If the ledger write fails, deletion is aborted cleanly.
 * 3. Deletes personal records, anonymises Attempts & Complaints, unsets Course.faculty.
 */
export async function deleteAccountAction(
  input: { password?: string; confirmEmail?: string } = {}
): Promise<ActionResponse<{ deleted: boolean }>> {
  return createAction(
    {
      name: 'deleteAccountAction',
      inputSchema: DeleteAccountSchema,
      allowedRoles: [
        USER_ROLES.STUDENT,
        USER_ROLES.TEACHER,
        USER_ROLES.ADMINISTRATOR,
        USER_ROLES.SUPERADMIN,
      ],
      handler: async (validated, { user: session }) => {
        const userId = session!.id;
        const user = await User.findById(userId);
        if (!user) {
          throw new Error('User account not found or already deleted.');
        }

        if ((user as any).authProvider === 'google') {
          if (
            !validated.confirmEmail ||
            validated.confirmEmail.toLowerCase() !== (user as any).email.toLowerCase()
          ) {
            throw new Error('Re-authentication failed: please enter your account email to confirm.');
          }
        } else {
          if (!validated.password) {
            throw new Error('Re-authentication failed: password is required.');
          }
          const isMatch = await bcrypt.compare(validated.password, (user as any).password);
          if (!isMatch) {
            logger.security('Account deletion rejected: invalid password', { userId });
            throw new Error('Re-authentication failed: incorrect password.');
          }
        }

        // 1. Write durable ledger entry BEFORE deleting anything (abort on failure)
        const ledgerEntry = await recordErasureInLedger(userId);

        // 2. Delete & anonymise database records + Cloudinary assets
        await purgeUserRecordsFromDb(userId);

        const cookieStore = await cookies();
        cookieStore.delete('authToken');

        logger.security('GDPR Right to Erasure executed', {
          erasedUserIdHash: ledgerEntry.erasedUserIdHmac,
          timestamp: ledgerEntry.erasedAt,
        });

        return { deleted: true };
      },
    },
    input
  );
}
