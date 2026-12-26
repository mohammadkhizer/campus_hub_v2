'use server';

import dbConnect from '@/lib/mongoose';
import FeedbackModel from '@/models/Feedback';
import { revalidatePath } from 'next/cache';
import { createAction, ActionResponse } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { z } from 'zod';

export async function serverSubmitFeedback(
  _studentId: string,
  content: string,
  rating: number
): Promise<ActionResponse<{ id: string }>> {
  return createAction(
    {
      name: 'serverSubmitFeedback',
      allowedRoles: [USER_ROLES.STUDENT],
      inputSchema: z.object({
        content: z.string().min(5, 'Feedback must be at least 5 characters').max(2000),
        rating: z.number().min(1).max(5),
      }),
      handler: async (validated, { user: session }) => {
        const feedback = await FeedbackModel.create({
          student: session!.id,
          content: validated.content,
          rating: validated.rating,
          isDisplayed: false,
        });
        return { id: feedback._id.toString() };
      },
    },
    { content, rating }
  );
}

export async function serverGetFeedbacks(): Promise<ActionResponse<any[]>> {
  return createAction(
    {
      name: 'serverGetFeedbacks',
      allowedRoles: [USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      handler: async () => {
        const feedbacks = await FeedbackModel.find()
          .populate('student', 'firstName lastName email role enrollmentNumber')
          .sort({ createdAt: -1 })
          .lean();

        return JSON.parse(JSON.stringify(feedbacks)).map((f: any) => ({
          ...f,
          id: f._id.toString(),
          studentName: f.student ? `${f.student.firstName} ${f.student.lastName}` : 'Unknown',
          studentEnrollment: f.student?.enrollmentNumber || 'N/A',
        }));
      },
    },
    {}
  );
}

export async function serverGetDisplayedFeedbacks() {
  try {
    await dbConnect();
    const feedbacks = await FeedbackModel.find({ isDisplayed: true })
      .populate('student', 'firstName lastName role')
      .sort({ createdAt: -1 })
      .lean();

    return JSON.parse(JSON.stringify(feedbacks)).map((f: any) => ({
      ...f,
      id: f._id.toString(),
      studentName: f.student ? `${f.student.firstName} ${f.student.lastName}` : 'Unknown',
    }));
  } catch (error) {
    logger.error('Error fetching displayed feedbacks', { error: (error as any)?.message });
    return [];
  }
}

export async function serverUpdateFeedbackStatus(
  feedbackId: string,
  isDisplayed: boolean
): Promise<ActionResponse<{ updated: boolean }>> {
  return createAction(
    {
      name: 'serverUpdateFeedbackStatus',
      allowedRoles: [USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({
        feedbackId: z.string().min(1),
        isDisplayed: z.boolean(),
      }),
      handler: async (validated) => {
        await FeedbackModel.findByIdAndUpdate(validated.feedbackId, { isDisplayed: validated.isDisplayed });
        revalidatePath('/superadmin/feedback');
        revalidatePath('/');
        return { updated: true };
      },
    },
    { feedbackId, isDisplayed }
  );
}

export async function serverDeleteFeedback(feedbackId: string): Promise<ActionResponse<{ deleted: boolean }>> {
  return createAction(
    {
      name: 'serverDeleteFeedback',
      allowedRoles: [USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({
        feedbackId: z.string().min(1),
      }),
      handler: async (validated) => {
        await FeedbackModel.findByIdAndDelete(validated.feedbackId);
        revalidatePath('/superadmin/feedback');
        revalidatePath('/');
        return { deleted: true };
      },
    },
    { feedbackId }
  );
}
