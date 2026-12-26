'use server';

import dbConnect from '@/lib/mongoose';
import QuizModel from '@/models/Quiz';
import AttemptModel from '@/models/Attempt';
import ClassroomModel from '@/models/Classroom';
import CourseModel from '@/models/Course';
import { checkRateLimit } from '@/lib/rate-limit';
import { getSessionAction } from '@/app/actions/auth';
import { toDTO } from '@/lib/dto';
import { notifyStudentsInCourse } from './courses';
import { createAction, ActionResponse } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { z } from 'zod';

class ForbiddenError extends Error {
  code = 'FORBIDDEN';
  constructor(message = 'Forbidden. You do not have permission.') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

const SUBMIT_GRACE_PERIOD_MS = 30 * 1000; // 30s grace period for network latency

function getEffectiveDeadline(attempt: any): Date | null {
  if (!attempt?.deadline) return null;
  const extraMs = (Number(attempt.extraTimeMinutes) || 0) * 60 * 1000;
  return new Date(new Date(attempt.deadline).getTime() + extraMs);
}

function toPlainAnswers(answers: any): Record<string, string> {
  if (!answers) return {};
  if (answers instanceof Map) {
    return Object.fromEntries(answers.entries());
  }
  return { ...answers };
}

function scoreAttemptAnswers(quiz: any, answersObj: Record<string, string>): number {
  let score = 0;
  ((quiz as any).questions || []).forEach((q: any) => {
    const qId = q._id.toString();
    const userAnswer = (answersObj[qId] || '').trim().toLowerCase();
    const correctAnswer = (q.correctAnswer || '').trim().toLowerCase();

    if (q.type === 'mcq' || q.type === 'fill-in-the-blanks') {
      if (userAnswer === correctAnswer) {
        score += q.points || 1;
      }
    }
  });
  return score;
}

async function finalizeExpiredAttemptIfNeeded(attempt: any, quiz: any) {
  if (!attempt || attempt.status !== 'in_progress') {
    return { attempt, wasExpired: false };
  }
  const effectiveDeadline = getEffectiveDeadline(attempt);
  if (!effectiveDeadline) {
    return { attempt, wasExpired: false };
  }
  if (Date.now() <= effectiveDeadline.getTime() + SUBMIT_GRACE_PERIOD_MS) {
    return { attempt, wasExpired: false };
  }

  const savedAnswers = toPlainAnswers(attempt.answers);
  const finalScore = scoreAttemptAnswers(quiz, savedAnswers);
  const completedAt = effectiveDeadline;

  await AttemptModel.findByIdAndUpdate(attempt._id.toString(), {
    status: 'completed',
    score: finalScore,
    answers: savedAnswers,
    completedAt,
  });

  return {
    attempt: {
      ...attempt,
      status: 'completed',
      score: finalScore,
      answers: savedAnswers,
      completedAt,
    },
    wasExpired: true,
  };
}

async function finalizeExpiredAttemptsForQuiz(quizId: string, quizObj?: any) {
  const activeAttempts = await AttemptModel.find({
    quiz: quizId,
    status: 'in_progress',
    isArchived: { $ne: true },
  }).lean();

  if (!activeAttempts || activeAttempts.length === 0) return;

  const quiz = quizObj || (await QuizModel.findById(quizId).lean());
  if (!quiz) return;

  for (const att of activeAttempts) {
    await finalizeExpiredAttemptIfNeeded(att, quiz);
  }
}

/**
 * Explicit allowlist serializer for Quiz DTOs.
 * Only authorized staff (administrator, superadmin, or the course's assigned teacher)
 * receive correctAnswer, explanation, and quiz password.
 */
function sanitizeQuizForCaller(dto: any, isAuthorizedStaff: boolean) {
  const baseQuestions = (dto.questions || []).map((q: any) => {
    const base: any = {
      id: q.id || q._id?.toString(),
      _id: q._id?.toString?.() ?? q._id,
      type: q.type,
      questionText: q.questionText,
      imageUrl: q.imageUrl,
      options: q.options,
      points: q.points,
    };
    if (isAuthorizedStaff) {
      base.correctAnswer = q.correctAnswer;
      base.explanation = q.explanation;
    }
    return base;
  });

  const sanitized: any = {
    id: dto.id || dto._id?.toString(),
    _id: dto._id?.toString?.() ?? dto._id,
    course: dto.course?.toString?.() ?? dto.course,
    title: dto.title,
    category: dto.category,
    description: dto.description,
    generationType: dto.generationType,
    difficulty: dto.difficulty,
    timeLimit: dto.timeLimit,
    isPublished: dto.isPublished,
    activityMonitoring: dto.activityMonitoring,
    hasPassword: Boolean(dto.password),
    questions: baseQuestions,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };

  if (isAuthorizedStaff) {
    sanitized.password = dto.password;
  }

  return sanitized;
}

async function assertTeacherOwnsCourse(teacherId: string, courseId: any) {
  if (!courseId) {
    throw new ForbiddenError('Quiz is not associated with a course you teach.');
  }
  const course = await CourseModel.findById(courseId).select('faculty').lean();
  if (!course || (course as any).faculty?.toString() !== teacherId) {
    throw new ForbiddenError('You do not have permission to access or modify this course quiz.');
  }
}

export async function serverGetQuizzes(adminId?: string) {
  try {
    const session = await getSessionAction();
    if (!session) return [];

    await dbConnect();

    if (session.role === USER_ROLES.STUDENT) {
      const classrooms = await ClassroomModel.find({ students: session.id }).select('courses').lean();
      const courseIds = classrooms.flatMap((c: any) => c.courses || []);
      const publishedCourses = await CourseModel.find({ _id: { $in: courseIds }, isPublished: true })
        .select('_id')
        .lean();
      const accessibleCourseIds = publishedCourses.map((c: any) => c._id);

      const quizzes = await QuizModel.find({
        course: { $in: accessibleCourseIds },
        isPublished: true,
      })
        .sort({ createdAt: -1 })
        .lean();

      return quizzes.map((q: any) => sanitizeQuizForCaller(toDTO<any>(q), false));
    }

    if (session.role === USER_ROLES.TEACHER) {
      const teacherCourses = await CourseModel.find({ faculty: session.id }).select('_id').lean();
      const courseIds = teacherCourses.map((c: any) => c._id);
      const quizzes = await QuizModel.find({ course: { $in: courseIds } })
        .sort({ createdAt: -1 })
        .lean();
      return quizzes.map((q: any) => sanitizeQuizForCaller(toDTO<any>(q), true));
    }

    if (session.role === USER_ROLES.ADMINISTRATOR || session.role === USER_ROLES.SUPERADMIN) {
      const query = adminId ? { adminId } : {};
      const quizzes = await QuizModel.find(query).sort({ createdAt: -1 }).lean();
      return quizzes.map((q: any) => sanitizeQuizForCaller(toDTO<any>(q), true));
    }

    return [];
  } catch (error) {
    logger.error('Error fetching quizzes', { error: (error as any)?.message });
    return [];
  }
}

export async function serverGetQuiz(id: string, quizPassword?: string) {
  try {
    const session = await getSessionAction();
    if (!session) return null;

    await dbConnect();

    const quiz = await QuizModel.findById(id).lean();
    if (!quiz) return null;

    const dto = toDTO<any>(quiz);

    if (session.role === USER_ROLES.STUDENT) {
      if (!(quiz as any).isPublished) return null;
      const course = await CourseModel.findById((quiz as any).course).select('isPublished').lean();
      if (!course || !(course as any).isPublished) return null;

      const isEnrolled = await ClassroomModel.exists({
        courses: (quiz as any).course,
        students: session.id,
      });
      if (!isEnrolled) return null;

      const requiredPassword = (quiz as any).password;
      if (requiredPassword && quizPassword !== requiredPassword) {
        if (quizPassword !== undefined) {
          const rl = await checkRateLimit(
            { limit: 5, windowMs: 15 * 60 * 1000 },
            'quiz-password',
            `${session.id}:${id}`
          );
          if (!rl.success) {
            const locked = sanitizeQuizForCaller(dto, false);
            return {
              ...locked,
              isLocked: true,
              rateLimited: true,
              retryAfterSeconds: rl.reset,
              questions: [],
            };
          }
        }

        const locked = sanitizeQuizForCaller(dto, false);
        return {
          ...locked,
          isLocked: true,
          questions: [],
        };
      }

      return {
        ...sanitizeQuizForCaller(dto, false),
        isLocked: false,
      };
    }

    if (session.role === USER_ROLES.TEACHER) {
      const course = await CourseModel.findById((quiz as any).course).select('faculty').lean();
      if (!course || (course as any).faculty?.toString() !== session.id) {
        return null;
      }
      return { ...sanitizeQuizForCaller(dto, true), isLocked: false };
    }

    if (session.role === USER_ROLES.ADMINISTRATOR || session.role === USER_ROLES.SUPERADMIN) {
      return { ...sanitizeQuizForCaller(dto, true), isLocked: false };
    }

    return null;
  } catch (error) {
    logger.error('Error fetching quiz', { error: (error as any)?.message });
    return null;
  }
}

export async function serverSaveQuiz(quiz: any) {
  try {
    const session = await getSessionAction();
    if (
      !session ||
      ![USER_ROLES.ADMINISTRATOR, USER_ROLES.TEACHER, USER_ROLES.SUPERADMIN].includes(session.role as any)
    ) {
      return { success: false, error: 'Unauthorized' };
    }

    const rl = await checkRateLimit({ limit: 5, windowMs: 60 * 1000 }, 'quiz-save');
    if (!rl.success) {
      return { success: false, error: `Rate limit exceeded. Please try again in ${rl.reset} seconds.` };
    }

    await dbConnect();

    if (quiz.id && quiz.id.length === 24) {
      const existing = await QuizModel.findById(quiz.id).select('course').lean();
      if (!existing) {
        return { success: false, error: 'Quiz not found' };
      }
      if (session.role === USER_ROLES.TEACHER) {
        await assertTeacherOwnsCourse(session.id, (existing as any).course);
      }
    }

    if (session.role === USER_ROLES.TEACHER) {
      await assertTeacherOwnsCourse(session.id, quiz.courseId);
    }

    const cleanedQuestions = (quiz.questions || []).map((q: any) => ({
      type: q.type || 'mcq',
      questionText: q.questionText,
      options: q.answerChoices || q.options || [],
      correctAnswer: q.correctAnswer,
      explanation: q.explanation || '',
      points: q.points || 1,
    }));

    const cleanData = {
      course: quiz.courseId,
      title: quiz.title,
      description: quiz.description,
      difficulty: quiz.difficulty || 'medium',
      timeLimit: Number(quiz.timeLimitMinutes) || 0,
      isPublished: quiz.published === undefined ? true : !!quiz.published,
      activityMonitoring: quiz.activityMonitoring === undefined ? true : !!quiz.activityMonitoring,
      password: quiz.password || '',
      questions: cleanedQuestions,
      generationType: quiz.generationType || 'manual',
    };

    if (quiz.id && quiz.id.length === 24) {
      await QuizModel.findByIdAndUpdate(quiz.id, cleanData, { new: true });
    } else {
      await QuizModel.create(cleanData);
      if (cleanData.isPublished) {
        notifyStudentsInCourse(cleanData.course, 'Quiz', cleanData.title, cleanData.description);
      }
    }

    return { success: true };
  } catch (error: any) {
    if (error instanceof ForbiddenError) {
      return { success: false, error: error.message, code: 'FORBIDDEN' };
    }
    logger.error('Error saving quiz', { error: error?.message });
    throw error;
  }
}

export async function serverDeleteQuiz(id: string): Promise<ActionResponse<{ deleted: boolean }>> {
  return createAction(
    {
      name: 'serverDeleteQuiz',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({ id: z.string().min(1) }),
      handler: async ({ id: quizId }, { user: session }) => {
        const quiz = await QuizModel.findById(quizId).lean();
        if (!quiz) throw new Error('Quiz not found');

        if (session!.role === USER_ROLES.TEACHER) {
          await assertTeacherOwnsCourse(session!.id, (quiz as any).course);
        }

        await QuizModel.findByIdAndDelete(quizId);
        return { deleted: true };
      },
    },
    { id }
  );
}

export async function serverStartAttempt(input: { quizId: string; quizPassword?: string }) {
  return createAction(
    {
      name: 'serverStartAttempt',
      allowedRoles: [USER_ROLES.STUDENT],
      inputSchema: z.object({
        quizId: z.string().min(1),
        quizPassword: z.string().optional(),
      }),
      handler: async (validated, { user: session }) => {
        const quiz = await QuizModel.findById(validated.quizId).lean();
        if (!quiz || !(quiz as any).isPublished) {
          throw new Error('Quiz not found or not published');
        }

        const course = await CourseModel.findById((quiz as any).course).select('isPublished').lean();
        if (!course || !(course as any).isPublished) {
          throw new ForbiddenError('Course is not available.');
        }

        const isEnrolled = await ClassroomModel.exists({
          courses: (quiz as any).course,
          students: session!.id,
        });
        if (!isEnrolled) {
          throw new ForbiddenError('You are not enrolled in this course.');
        }

        const existing = await AttemptModel.findOne({
          quiz: validated.quizId,
          student: session!.id,
          isArchived: { $ne: true },
        }).lean();

        if (existing) {
          const { attempt: checked, wasExpired } = await finalizeExpiredAttemptIfNeeded(existing, quiz);
          if (checked.status !== 'in_progress') {
            if (wasExpired) {
              return {
                attemptId: checked._id.toString(),
                status: checked.status,
                expired: true,
                score: checked.score,
                startedAt: checked.startedAt,
                deadline: checked.deadline,
                effectiveDeadline: getEffectiveDeadline(checked),
                extraTimeMinutes: checked.extraTimeMinutes || 0,
                savedAnswers: toPlainAnswers(checked.answers),
              };
            }
            throw new Error('You have already completed this quiz. Multiple attempts are not allowed.');
          }

          return {
            attemptId: checked._id.toString(),
            status: 'in_progress',
            expired: false,
            startedAt: checked.startedAt,
            deadline: checked.deadline,
            effectiveDeadline: getEffectiveDeadline(checked),
            extraTimeMinutes: checked.extraTimeMinutes || 0,
            savedAnswers: toPlainAnswers(checked.answers),
          };
        }

        // New attempt: verify quiz password (counting only FAILED attempts)
        const requiredPassword = (quiz as any).password;
        if (requiredPassword && validated.quizPassword !== requiredPassword) {
          if (validated.quizPassword !== undefined) {
            const rl = await checkRateLimit(
              { limit: 5, windowMs: 15 * 60 * 1000 },
              'quiz-password',
              `${session!.id}:${validated.quizId}`
            );
            if (!rl.success) {
              throw new Error(`Too many quiz password attempts. Try again in ${rl.reset} seconds.`);
            }
          }
          throw new ForbiddenError('Invalid quiz password.');
        }

        const startedAt = new Date();
        const timeLimitMinutes = Number((quiz as any).timeLimit) || 0;
        const deadline =
          timeLimitMinutes > 0 ? new Date(startedAt.getTime() + timeLimitMinutes * 60 * 1000) : null;

        try {
          const created = await AttemptModel.create({
            quiz: validated.quizId,
            student: session!.id,
            score: 0,
            totalQuestions: ((quiz as any).questions || []).length,
            startedAt,
            deadline,
            extraTimeMinutes: 0,
            lastSavedAt: startedAt,
            passwordVerified: true,
            status: 'in_progress',
            answers: {},
          });

          return {
            attemptId: created._id.toString(),
            status: 'in_progress',
            expired: false,
            startedAt,
            deadline,
            effectiveDeadline: deadline,
            extraTimeMinutes: 0,
            savedAnswers: {},
          };
        } catch (err: any) {
          if (err?.code === 11000) {
            const raced = await AttemptModel.findOne({
              quiz: validated.quizId,
              student: session!.id,
              isArchived: { $ne: true },
            }).lean();
            if (raced && (raced as any).status === 'in_progress') {
              return {
                attemptId: (raced as any)._id.toString(),
                status: 'in_progress',
                expired: false,
                startedAt: (raced as any).startedAt,
                deadline: (raced as any).deadline,
                effectiveDeadline: getEffectiveDeadline(raced),
                extraTimeMinutes: (raced as any).extraTimeMinutes || 0,
                savedAnswers: toPlainAnswers((raced as any).answers),
              };
            }
            throw new Error('You have already submitted an attempt for this quiz.');
          }
          throw err;
        }
      },
    },
    input
  );
}

export async function serverAutosaveAttempt(input: { quizId: string; answers: Record<string, string> }) {
  return createAction(
    {
      name: 'serverAutosaveAttempt',
      allowedRoles: [USER_ROLES.STUDENT],
      inputSchema: z.object({
        quizId: z.string().min(1),
        answers: z.record(z.string()),
      }),
      handler: async (validated, { user: session }) => {
        const quiz = await QuizModel.findById(validated.quizId).lean();
        if (!quiz) throw new Error('Quiz not found');

        const existing = await AttemptModel.findOne({
          quiz: validated.quizId,
          student: session!.id,
          isArchived: { $ne: true },
        }).lean();

        if (!existing) {
          throw new Error('No active attempt found. Please start the quiz first.');
        }

        if ((existing as any).status !== 'in_progress') {
          throw new Error('Attempt has already been finalized.');
        }

        const { wasExpired } = await finalizeExpiredAttemptIfNeeded(existing, quiz);
        if (wasExpired) {
          throw new Error('Time limit exceeded. Your last saved answers were finalized.');
        }

        const now = new Date();
        const updated = await AttemptModel.findOneAndUpdate(
          { _id: (existing as any)._id, status: 'in_progress', isArchived: { $ne: true } },
          { $set: { answers: validated.answers, lastSavedAt: now } },
          { returnDocument: 'after' }
        );
        if (!updated) {
          throw new Error('Attempt has already been finalized.');
        }

        return { saved: true, lastSavedAt: now };
      },
    },
    input
  );
}

export async function serverSaveAttempt(attemptData: any) {
  return createAction(
    {
      name: 'serverSaveAttempt',
      allowedRoles: [USER_ROLES.STUDENT],
      inputSchema: z.object({
        quizId: z.string().min(1),
        studentId: z.string().min(1),
        answers: z.record(z.string()),
        status: z.string().optional(),
        quizPassword: z.string().optional(),
        requestId: z.string().optional(),
      }),
      handler: async (validatedData, { user: session }) => {
        if (validatedData.studentId !== session!.id) {
          throw new ForbiddenError('Security Violation: Cannot submit on behalf of another user.');
        }

        const quiz = await QuizModel.findById(validatedData.quizId).lean();
        if (!quiz || !(quiz as any).isPublished) {
          throw new Error('Quiz not found or not published');
        }

        const course = await CourseModel.findById((quiz as any).course).select('isPublished').lean();
        if (!course || !(course as any).isPublished) {
          throw new ForbiddenError('Course is not available.');
        }

        const isEnrolled = await ClassroomModel.exists({
          courses: (quiz as any).course,
          students: session!.id,
        });
        if (!isEnrolled) {
          throw new ForbiddenError('You are not enrolled in this course.');
        }

        const existingAttempt = await AttemptModel.findOne({
          quiz: validatedData.quizId,
          student: session!.id,
          isArchived: { $ne: true },
        }).lean();

        if (existingAttempt) {
          if ((existingAttempt as any).status !== 'in_progress') {
            throw new Error('You have already submitted an attempt for this quiz.');
          }

          // After a verified start, do NOT re-ask for the password on submit
          const requiredPassword = (quiz as any).password;
          if (
            requiredPassword &&
            !(existingAttempt as any).passwordVerified &&
            validatedData.quizPassword !== requiredPassword
          ) {
            throw new ForbiddenError('Invalid quiz password.');
          }

          const { wasExpired } = await finalizeExpiredAttemptIfNeeded(existingAttempt, quiz);
          if (wasExpired) {
            throw new Error(
              'Submission rejected: deadline exceeded. Your last saved answers were finalized.'
            );
          }

          const finalStatus = validatedData.status || 'completed';
          const clientAnswers = validatedData.answers || {};
          const serverCalculatedScore =
            finalStatus === 'disqualified' ? 0 : scoreAttemptAnswers(quiz, clientAnswers);

          const updated = await AttemptModel.findOneAndUpdate(
            { _id: (existingAttempt as any)._id, status: 'in_progress', isArchived: { $ne: true } },
            {
              $set: {
                score: serverCalculatedScore,
                answers: clientAnswers,
                status: finalStatus,
                completedAt: new Date(),
              },
            },
            { returnDocument: 'after' }
          );
          if (!updated) {
            throw new Error('You have already submitted an attempt for this quiz.');
          }

          return {
            success: true,
            id: (existingAttempt as any)._id.toString(),
            score: serverCalculatedScore,
          };
        }

        // Legacy direct submit (no prior serverStartAttempt)
        const requiredPassword = (quiz as any).password;
        if (requiredPassword && validatedData.quizPassword !== requiredPassword) {
          const rl = await checkRateLimit(
            { limit: 5, windowMs: 15 * 60 * 1000 },
            'quiz-password',
            `${session!.id}:${validatedData.quizId}`
          );
          if (!rl.success) {
            throw new Error(`Too many quiz password attempts. Try again in ${rl.reset} seconds.`);
          }
          throw new ForbiddenError('Invalid quiz password.');
        }

        const clientAnswers = validatedData.answers || {};
        const finalStatus = validatedData.status || 'completed';
        const serverCalculatedScore =
          finalStatus === 'disqualified' ? 0 : scoreAttemptAnswers(quiz, clientAnswers);

        try {
          const attempt = await AttemptModel.create({
            quiz: validatedData.quizId,
            student: session!.id,
            score: serverCalculatedScore,
            totalQuestions: (quiz as any).questions.length,
            answers: clientAnswers,
            status: finalStatus,
            passwordVerified: Boolean(requiredPassword),
            startedAt: new Date(),
            completedAt: new Date(),
          });

          return {
            success: true,
            id: attempt._id.toString(),
            score: serverCalculatedScore,
          };
        } catch (err: any) {
          if (err?.code === 11000) {
            throw new Error('You have already submitted an attempt for this quiz.');
          }
          throw err;
        }
      },
    },
    attemptData
  );
}

export async function serverGetAttempts(studentId: string): Promise<ActionResponse<any[]>> {
  return createAction(
    {
      name: 'serverGetAttempts',
      allowedRoles: [
        USER_ROLES.STUDENT,
        USER_ROLES.TEACHER,
        USER_ROLES.ADMINISTRATOR,
        USER_ROLES.SUPERADMIN,
      ],
      inputSchema: z.object({ studentId: z.string().min(1) }),
      handler: async ({ studentId: targetStudentId }, { user: session }) => {
        if (session!.role === USER_ROLES.STUDENT && targetStudentId !== session!.id) {
          throw new ForbiddenError('Cannot read another student’s attempts.');
        }

        const attempts = await AttemptModel.find({
          student: targetStudentId,
          status: { $ne: 'in_progress' },
          isArchived: { $ne: true },
        })
          .populate('student', 'firstName lastName email enrollmentNumber')
          .populate('quiz', 'title course')
          .sort({ completedAt: -1 })
          .lean();

        let filtered = attempts;
        if (session!.role === USER_ROLES.TEACHER) {
          const teacherCourses = await CourseModel.find({ faculty: session!.id }).select('_id').lean();
          const courseIdSet = new Set(teacherCourses.map((c: any) => c._id.toString()));
          filtered = attempts.filter((a: any) => courseIdSet.has(a.quiz?.course?.toString()));
        }

        return toDTO<any>(filtered).map((a: any) => ({
          ...a,
          studentName: a.student ? `${a.student.firstName} ${a.student.lastName}` : 'Unknown',
          studentEmail: a.student?.email || 'N/A',
          studentEnrollment: a.student?.enrollmentNumber || 'N/A',
          quizTitle: a.quiz?.title || 'Unknown Quiz',
          attemptedCount: a.answers ? Object.keys(a.answers).length : 0,
        }));
      },
    },
    { studentId }
  );
}

export async function serverGetAllAttempts(): Promise<ActionResponse<any[]>> {
  return createAction(
    {
      name: 'serverGetAllAttempts',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      handler: async (_input, { user: session }) => {
        let quizFilter: any = { status: { $ne: 'in_progress' }, isArchived: { $ne: true } };
        if (session!.role === USER_ROLES.TEACHER) {
          const teacherCourses = await CourseModel.find({ faculty: session!.id }).select('_id').lean();
          const courseIds = teacherCourses.map((c: any) => c._id);
          const teacherQuizzes = await QuizModel.find({ course: { $in: courseIds } }).select('_id').lean();
          quizFilter = {
            quiz: { $in: teacherQuizzes.map((q: any) => q._id) },
            status: { $ne: 'in_progress' },
            isArchived: { $ne: true },
          };
        }

        const attempts = await AttemptModel.find(quizFilter)
          .populate('student', 'firstName lastName email enrollmentNumber')
          .populate('quiz', 'title')
          .sort({ completedAt: -1 })
          .lean();

        return toDTO<any>(attempts).map((a: any) => ({
          ...a,
          studentName: a.student ? `${a.student.firstName} ${a.student.lastName}` : 'Unknown',
          studentEmail: a.student?.email || 'N/A',
          studentEnrollment: a.student?.enrollmentNumber || 'N/A',
          quizTitle: a.quiz?.title || 'Unknown Quiz',
          attemptedCount: a.answers ? Object.keys(a.answers).length : 0,
        }));
      },
    },
    {}
  );
}

export async function serverGetQuizAttempts(quizId: string): Promise<ActionResponse<any[]>> {
  return createAction(
    {
      name: 'serverGetQuizAttempts',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({ quizId: z.string().min(1) }),
      handler: async ({ quizId: qId }, { user: session }) => {
        const quiz = await QuizModel.findById(qId).lean();
        if (session!.role === USER_ROLES.TEACHER) {
          if (!quiz) throw new Error('Quiz not found');
          await assertTeacherOwnsCourse(session!.id, (quiz as any).course);
        }

        if (quiz) {
          await finalizeExpiredAttemptsForQuiz(qId, quiz);
        }

        const attempts = await AttemptModel.find({
          quiz: qId,
          status: { $ne: 'in_progress' },
          isArchived: { $ne: true },
        })
          .populate('student', 'firstName lastName email enrollmentNumber')
          .sort({ score: -1, completedAt: 1 })
          .lean();

        const dtoAttempts = toDTO<any[]>(attempts);

        return dtoAttempts.map((a: any) => ({
          ...a,
          studentName: a.student ? `${a.student.firstName} ${a.student.lastName}` : 'Unknown',
          studentEmail: a.student?.email || 'N/A',
          studentEnrollment: a.student?.enrollmentNumber || 'N/A',
          attemptedCount: a.answers ? Object.keys(a.answers).length : 0,
        }));
      },
    },
    { quizId }
  );
}

export async function serverDeleteAttempt(attemptId: string): Promise<ActionResponse<{ deleted: boolean }>> {
  return createAction(
    {
      name: 'serverDeleteAttempt',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({ attemptId: z.string().min(1) }),
      handler: async ({ attemptId: aId }, { user: session }) => {
        if (session!.role === USER_ROLES.TEACHER) {
          const attempt = await AttemptModel.findById(aId).select('quiz').lean();
          if (!attempt) throw new Error('Attempt not found');
          const quiz = await QuizModel.findById((attempt as any).quiz).select('course').lean();
          await assertTeacherOwnsCourse(session!.id, (quiz as any)?.course);
        }

        await AttemptModel.findByIdAndDelete(aId);
        return { deleted: true };
      },
    },
    { attemptId }
  );
}

export async function serverGradeAttempt(
  attemptId: string,
  score: number,
  feedback: string
): Promise<ActionResponse<{ graded: boolean }>> {
  return createAction(
    {
      name: 'serverGradeAttempt',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({
        attemptId: z.string().min(1),
        score: z.number().min(0),
        feedback: z.string().default(''),
      }),
      handler: async (validated, { user: session }) => {
        if (session!.role === USER_ROLES.TEACHER) {
          const attempt = await AttemptModel.findById(validated.attemptId).select('quiz').lean();
          if (!attempt) throw new Error('Attempt not found');
          const quiz = await QuizModel.findById((attempt as any).quiz).select('course').lean();
          await assertTeacherOwnsCourse(session!.id, (quiz as any)?.course);
        }

        await AttemptModel.findByIdAndUpdate(validated.attemptId, {
          score: validated.score,
          feedback: validated.feedback,
          status: 'completed',
        });
        return { graded: true };
      },
    },
    { attemptId, score, feedback }
  );
}

export async function serverGetAttempt(attemptId: string): Promise<ActionResponse<any | null>> {
  return createAction(
    {
      name: 'serverGetAttempt',
      allowedRoles: [
        USER_ROLES.STUDENT,
        USER_ROLES.TEACHER,
        USER_ROLES.ADMINISTRATOR,
        USER_ROLES.SUPERADMIN,
      ],
      inputSchema: z.object({ attemptId: z.string().min(1) }),
      handler: async ({ attemptId: aId }, { user: session }) => {
        const attempt = await AttemptModel.findById(aId)
          .populate('student', 'firstName lastName email enrollmentNumber')
          .lean();

        if (!attempt) return null;

        const studentId =
          (attempt as any).student?._id?.toString?.() ?? (attempt as any).student?.toString?.();

        if (session!.role === USER_ROLES.STUDENT && studentId !== session!.id) {
          throw new ForbiddenError('Cannot view another student’s attempt.');
        }

        if (session!.role === USER_ROLES.TEACHER) {
          const quiz = await QuizModel.findById((attempt as any).quiz).select('course').lean();
          await assertTeacherOwnsCourse(session!.id, (quiz as any)?.course);
        }

        const data = toDTO<any>(attempt);
        return {
          ...data,
          studentName: data.student ? `${data.student.firstName} ${data.student.lastName}` : 'Unknown',
          studentEmail: data.student?.email || 'N/A',
          studentEnrollment: data.student?.enrollmentNumber || 'N/A',
        };
      },
    },
    { attemptId }
  );
}


export async function serverGrantExtraTime(input: {
  quizId: string;
  studentId?: string;
  extraMinutes: number;
  reason: string;
}): Promise<ActionResponse<{ updatedCount: number }>> {
  return createAction(
    {
      name: 'serverGrantExtraTime',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({
        quizId: z.string().min(1),
        studentId: z.string().min(1).optional(),
        extraMinutes: z.number().int().min(1).max(180),
        reason: z.string().trim().min(5, 'A reason (min 5 characters) is required.'),
      }),
      handler: async (validated, { user: session }) => {
        const quiz = await QuizModel.findById(validated.quizId).select('course').lean();
        if (!quiz) throw new Error('Quiz not found');

        if (session!.role === USER_ROLES.TEACHER) {
          await assertTeacherOwnsCourse(session!.id, (quiz as any).course);
        }

        const query: Record<string, any> = {
          quiz: validated.quizId,
          isArchived: { $ne: true },
        };
        if (validated.studentId) {
          query.student = validated.studentId;
        }

        const attempts = await AttemptModel.find(query).lean();
        let updatedCount = 0;
        const now = Date.now();

        for (const att of attempts) {
          const oldExtra = Number((att as any).extraTimeMinutes) || 0;
          const newExtra = oldExtra + validated.extraMinutes;
          const oldStatus = (att as any).status;

          const updateSet: Record<string, any> = { extraTimeMinutes: newExtra };
          const updateOp: Record<string, any> = { $set: updateSet };

          let newStatus = oldStatus;
          if ((att as any).deadline && oldStatus === 'completed') {
            const newDeadlineMs =
              new Date((att as any).deadline).getTime() + newExtra * 60 * 1000;
            if (newDeadlineMs > now) {
              updateSet.status = 'in_progress';
              updateOp.$unset = { completedAt: 1 };
              newStatus = 'in_progress';
            }
          }

          await AttemptModel.findByIdAndUpdate((att as any)._id.toString(), updateOp);
          updatedCount += 1;

          logger.security('Exam extra time granted', {
            actorId: session!.id,
            actorEmail: session!.email,
            when: new Date().toISOString(),
            reason: validated.reason,
            quizId: validated.quizId,
            attemptId: (att as any)._id.toString(),
            studentId: (att as any).student?.toString?.() ?? validated.studentId,
            oldExtraTimeMinutes: oldExtra,
            newExtraTimeMinutes: newExtra,
            oldStatus,
            newStatus,
          });
        }

        return { updatedCount };
      },
    },
    input
  );
}

export async function serverResetAttempt(input: {
  attemptId: string;
  reason: string;
}): Promise<ActionResponse<{ archived: boolean }>> {
  return createAction(
    {
      name: 'serverResetAttempt',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: z.object({
        attemptId: z.string().min(1),
        reason: z.string().trim().min(5, 'A reason (min 5 characters) is required.'),
      }),
      handler: async (validated, { user: session }) => {
        const attempt = await AttemptModel.findById(validated.attemptId).lean();
        if (!attempt) throw new Error('Attempt not found');
        if ((attempt as any).isArchived) {
          throw new Error('Attempt is already archived.');
        }

        const quiz = await QuizModel.findById((attempt as any).quiz).select('course').lean();
        if (!quiz) throw new Error('Quiz not found');

        if (session!.role === USER_ROLES.TEACHER) {
          await assertTeacherOwnsCourse(session!.id, (quiz as any).course);
        }

        const archivedAt = new Date();
        await AttemptModel.findByIdAndUpdate(validated.attemptId, {
          isArchived: true,
          archivedAt,
          archivedBy: session!.id,
          archiveReason: validated.reason,
        });

        logger.security('Exam attempt reset (archived)', {
          actorId: session!.id,
          actorEmail: session!.email,
          when: archivedAt.toISOString(),
          reason: validated.reason,
          attemptId: validated.attemptId,
          quizId: (attempt as any).quiz?.toString?.(),
          studentId: (attempt as any).student?.toString?.(),
          oldStatus: (attempt as any).status,
          oldArchived: false,
          newArchived: true,
        });

        return { archived: true };
      },
    },
    input
  );
}
