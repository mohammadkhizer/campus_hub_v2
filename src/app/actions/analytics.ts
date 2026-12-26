'use server';

import UserModel from '@/models/User';
import QuizModel from '@/models/Quiz';
import AttemptModel from '@/models/Attempt';
import FeedbackModel from '@/models/Feedback';
import { createAction, ActionResponse } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';

export async function serverGetAnalyticsData(): Promise<ActionResponse<any>> {
  return createAction(
    {
      name: 'serverGetAnalyticsData',
      allowedRoles: [USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      handler: async () => {
        const totalUsers = await UserModel.countDocuments();
        const students = await UserModel.countDocuments({ role: 'student' });
        const teachers = await UserModel.countDocuments({ role: 'teacher' });
        const admins = await UserModel.countDocuments({ role: { $in: ['administrator', 'superadmin'] } });

        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

        const registrations = await UserModel.aggregate([
          { $match: { createdAt: { $gte: sevenDaysAgo } } },
          {
            $group: {
              _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ]);

        const totalQuizzes = await QuizModel.countDocuments();
        const totalAttempts = await AttemptModel.countDocuments({
          status: { $ne: 'in_progress' },
          isArchived: { $ne: true },
        });

        const scoreStats = await AttemptModel.aggregate([
          {
            $match: {
              status: { $ne: 'in_progress' },
              isArchived: { $ne: true },
              totalQuestions: { $gt: 0 },
            },
          },
          {
            $group: {
              _id: null,
              avgScore: { $avg: { $divide: ['$score', '$totalQuestions'] } },
              totalPoints: { $sum: '$score' },
            },
          },
        ]);

        const totalFeedbacks = await FeedbackModel.countDocuments();
        const displayedFeedbacks = await FeedbackModel.countDocuments({ isDisplayed: true });

        return {
          users: {
            total: totalUsers,
            students,
            teachers,
            admins,
          },
          trends: {
            registrations: registrations.map((r: any) => ({ date: r._id, count: r.count })),
          },
          quizzes: {
            total: totalQuizzes,
            attempts: totalAttempts,
            avgAccuracy: scoreStats[0]?.avgScore ? Math.round(scoreStats[0].avgScore * 100) : 0,
          },
          feedback: {
            total: totalFeedbacks,
            displayed: displayedFeedbacks,
          },
        };
      },
    },
    {}
  );
}
