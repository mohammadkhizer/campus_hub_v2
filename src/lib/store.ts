'use server';

import { Quiz, QuizAttempt } from './types';
import {
  serverGetQuizzes,
  serverGetQuiz,
  serverSaveQuiz,
  serverDeleteQuiz,
  serverStartAttempt,
  serverAutosaveAttempt,
  serverGrantExtraTime,
  serverResetAttempt,
  serverGetAttempts,
  serverSaveAttempt,
  serverGetAllAttempts,
  serverGetQuizAttempts,
  serverDeleteAttempt,
} from '@/app/actions/quizzes';
import {
  serverSubmitFeedback,
  serverGetFeedbacks,
  serverGetDisplayedFeedbacks,
  serverUpdateFeedbackStatus,
  serverDeleteFeedback,
} from '@/app/actions/feedback';
import { serverGetAnalyticsData } from '@/app/actions/analytics';

// -- QUIZZES VIA MONGODB -- //

export const getQuizzes = async (adminId?: string): Promise<Quiz[]> => {
  return await serverGetQuizzes(adminId);
};

export const getQuiz = async (id: string, quizPassword?: string): Promise<Quiz | null> => {
  return await serverGetQuiz(id, quizPassword);
};

export const saveQuiz = async (quiz: Quiz) => {
  return await serverSaveQuiz(quiz);
};

export const deleteQuiz = async (_adminId: string, id: string, _wasPublished: boolean) => {
  return await serverDeleteQuiz(id);
};

export const getAttempts = async (studentId: string): Promise<QuizAttempt[]> => {
  const res = await serverGetAttempts(studentId);
  return res.success ? res.data : [];
};

export const getAllAttempts = async (): Promise<QuizAttempt[]> => {
  const res = await serverGetAllAttempts();
  return res.success ? res.data : [];
};

export const getQuizAttempts = async (quizId: string): Promise<QuizAttempt[]> => {
  const res = await serverGetQuizAttempts(quizId);
  return res.success ? res.data : [];
};

export const deleteAttempt = async (attemptId: string) => {
  return await serverDeleteAttempt(attemptId);
};

export const saveAttempt = async (_studentId: string, attempt: QuizAttempt) => {
  return await serverSaveAttempt(attempt);
};

export const startAttempt = async (quizId: string, quizPassword?: string) => {
  return await serverStartAttempt({ quizId, quizPassword });
};

export const autosaveAttempt = async (quizId: string, answers: Record<string, string>) => {
  return await serverAutosaveAttempt({ quizId, answers });
};

export const grantExtraTime = async (input: {
  quizId: string;
  studentId?: string;
  extraMinutes: number;
  reason: string;
}) => {
  return await serverGrantExtraTime(input);
};

export const resetAttempt = async (attemptId: string, reason: string) => {
  return await serverResetAttempt({ attemptId, reason });
};

// -- FEEDBACK & ANALYTICS -- //

export const submitFeedback = async (studentId: string, content: string, rating: number) => {
  return await serverSubmitFeedback(studentId, content, rating);
};

export const getFeedbacks = async () => {
  const res = await serverGetFeedbacks();
  return res.success ? res.data : [];
};

export const getDisplayedFeedbacks = async () => {
  return await serverGetDisplayedFeedbacks();
};

export const updateFeedbackStatus = async (feedbackId: string, isDisplayed: boolean) => {
  return await serverUpdateFeedbackStatus(feedbackId, isDisplayed);
};

export const deleteFeedback = async (feedbackId: string) => {
  return await serverDeleteFeedback(feedbackId);
};

export const getAnalyticsData = async () => {
  const res = await serverGetAnalyticsData();
  return res.success ? res.data : null;
};
