'use server';

import { cookies } from 'next/headers';
import dbConnect from '@/lib/mongoose';
import User from '@/models/User';
import bcrypt from 'bcryptjs';
import { getSessionAction } from '@/app/actions/auth';
import { createAction, ActionResponse } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';
import { revalidatePath } from 'next/cache';
import { logger } from '@/lib/logger';
import { z } from 'zod';

const UpdateProfileSchema = z
  .object({
    firstName: z.string().min(2).max(100),
    lastName: z.string().min(2).max(100),
    contactNumber: z.string().max(30).optional().or(z.literal('')),
    currentPassword: z.string().optional(),
    newPassword: z.string().min(6).optional().or(z.literal('')),
    requestId: z.string().optional(),
  })
  .strict();

const NotificationPrefsSchema = z
  .object({
    notes: z.boolean(),
    announcements: z.boolean(),
    requestId: z.string().optional(),
  })
  .strict();

/**
 * Get full profile of the currently logged-in user, including stats and preferences.
 */
export async function getMyProfile() {
  const session = await getSessionAction();
  if (!session) return null;

  await dbConnect();
  const user = await User.findById(session.id).select('-password').lean();
  if (!user) return null;

  const userData = JSON.parse(JSON.stringify(user));

  let stats: Record<string, number> = {};

  if (session.role === 'student') {
    const EnrollmentModel = (await import('@/models/Enrollment')).default;
    const AttemptModel = (await import('@/models/Attempt')).default;
    const ClassroomModel = (await import('@/models/Classroom')).default;

    const [enrollmentCount, attemptCount, classroomCount] = await Promise.all([
      EnrollmentModel.countDocuments({ student: session.id }),
      AttemptModel.countDocuments({ student: session.id, status: { $ne: 'in_progress' } }),
      ClassroomModel.countDocuments({ students: session.id }),
    ]);

    stats = {
      coursesEnrolled: enrollmentCount,
      quizzesCompleted: attemptCount,
      classrooms: classroomCount,
    };
  } else if (session.role === 'teacher') {
    const CourseModel = (await import('@/models/Course')).default;
    const ClassroomModel = (await import('@/models/Classroom')).default;
    const QuizModel = (await import('@/models/Quiz')).default;

    const teacherCourses = await CourseModel.find({ faculty: session.id }).select('_id').lean();
    const courseIds = teacherCourses.map((c: any) => c._id);

    const [courseCount, classroomCount, quizCount] = await Promise.all([
      Promise.resolve(teacherCourses.length),
      ClassroomModel.countDocuments({ courses: { $in: courseIds } }),
      QuizModel.countDocuments({ course: { $in: courseIds } }),
    ]);

    stats = {
      coursesManaged: courseCount,
      classrooms: classroomCount,
      quizzesCreated: quizCount,
    };
  } else if (session.role === 'administrator') {
    const CourseModel = (await import('@/models/Course')).default;
    const ClassroomModel = (await import('@/models/Classroom')).default;
    const UserModel = (await import('@/models/User')).default;

    const [courseCount, classroomCount, userCount] = await Promise.all([
      CourseModel.countDocuments({}),
      ClassroomModel.countDocuments({}),
      UserModel.countDocuments({}),
    ]);

    stats = {
      totalCourses: courseCount,
      totalClassrooms: classroomCount,
      totalUsers: userCount,
    };
  }

  return {
    id: userData._id.toString(),
    firstName: userData.firstName,
    lastName: userData.lastName,
    email: userData.email,
    role: userData.role,
    enrollmentNumber: userData.enrollmentNumber,
    contactNumber: userData.contactNumber,
    authProvider: (userData.authProvider || 'local') as 'local' | 'google',
    notificationPrefs: {
      notes: userData.notificationPrefs?.notes ?? true,
      announcements: userData.notificationPrefs?.announcements ?? true,
    },
    createdAt: userData.createdAt,
    stats,
  };
}

/**
 * Update the currently logged-in user's own profile (or password for local users).
 * Email, role, and enrollmentNumber are read-only.
 */
export async function updateMyProfile(data: any) {
  return createAction(
    {
      name: 'updateMyProfile',
      inputSchema: UpdateProfileSchema,
      allowedRoles: [
        USER_ROLES.STUDENT,
        USER_ROLES.TEACHER,
        USER_ROLES.ADMINISTRATOR,
        USER_ROLES.SUPERADMIN,
      ],
      handler: async (validatedData, { user: session }) => {
        const { firstName, lastName, contactNumber, currentPassword, newPassword } = validatedData;

        const user = await User.findById(session!.id);
        if (!user) throw new Error('User not found.');

        const updateFields: Record<string, any> = {
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          contactNumber: contactNumber?.trim() || null,
        };

        const updateQuery: Record<string, any> = { $set: updateFields };

        if (newPassword && newPassword.trim().length > 0) {
          if ((user as any).authProvider === 'google') {
            throw new Error('Password changes are not available for Google-only accounts.');
          }
          if (!currentPassword) {
            throw new Error('Current password is required to set a new password.');
          }
          const isMatch = await bcrypt.compare(currentPassword, (user as any).password);
          if (!isMatch) {
            logger.security('Failed password change attempt: Incorrect current password', {
              userId: session!.id,
            });
            throw new Error('Current password is incorrect.');
          }
          updateFields.password = await bcrypt.hash(newPassword, 12);
          updateQuery.$inc = { passwordVersion: 1 };
        }

        await User.findByIdAndUpdate(session!.id, updateQuery);
        logger.info('Profile updated', { userId: session!.id });
        revalidatePath('/settings');
        revalidatePath('/profile');
        return { success: true };
      },
    },
    data
  );
}

/**
 * Invalidate all active sessions for the current user by incrementing passwordVersion.
 */
export async function logoutAllDevicesAction(): Promise<ActionResponse<{ loggedOutAll: boolean }>> {
  return createAction(
    {
      name: 'logoutAllDevicesAction',
      allowedRoles: [
        USER_ROLES.STUDENT,
        USER_ROLES.TEACHER,
        USER_ROLES.ADMINISTRATOR,
        USER_ROLES.SUPERADMIN,
      ],
      handler: async (_input, { user: session }) => {
        await User.findByIdAndUpdate(session!.id, { $inc: { passwordVersion: 1 } });
        const cookieStore = await cookies();
        cookieStore.delete('authToken');
        logger.security('User logged out of all devices', { userId: session!.id });
        return { loggedOutAll: true };
      },
    },
    {}
  );
}

/**
 * Update optional notification toggles (notes and announcements).
 * Quiz, assignment, and security emails are mandatory and cannot be disabled.
 */
export async function updateNotificationPrefsAction(data: {
  notes: boolean;
  announcements: boolean;
  requestId?: string;
}): Promise<ActionResponse<{ notificationPrefs: { notes: boolean; announcements: boolean } }>> {
  return createAction(
    {
      name: 'updateNotificationPrefsAction',
      inputSchema: NotificationPrefsSchema,
      allowedRoles: [
        USER_ROLES.STUDENT,
        USER_ROLES.TEACHER,
        USER_ROLES.ADMINISTRATOR,
        USER_ROLES.SUPERADMIN,
      ],
      handler: async (validated, { user: session }) => {
        const prefs = {
          notes: validated.notes,
          announcements: validated.announcements,
        };
        await User.findByIdAndUpdate(session!.id, {
          $set: { notificationPrefs: prefs },
        });
        revalidatePath('/settings');
        return { notificationPrefs: prefs };
      },
    },
    data
  );
}
