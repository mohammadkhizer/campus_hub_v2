'use server';

import { generateQuizQuestions } from '@/ai/flows/generate-quiz-questions';
import type {
  GenerateQuizQuestionsInput,
  GenerateQuizQuestionsOutput,
} from '@/ai/flows/generate-quiz-questions';
import { createAction, ActionResponse } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';
import { z } from 'zod';

export { type GenerateQuizQuestionsInput, type GenerateQuizQuestionsOutput };

const GenerateQuizSchema = z.object({
  contextText: z.string().optional(),
  topicKeywords: z.array(z.string()).optional(),
  numQuestions: z.number().int().min(1).max(10).default(5),
  difficulty: z.enum(['easy', 'medium', 'hard']),
});

export async function generateQuizQuestionsAction(
  input: GenerateQuizQuestionsInput
): Promise<ActionResponse<GenerateQuizQuestionsOutput>> {
  return createAction(
    {
      name: 'generateQuizQuestionsAction',
      allowedRoles: [USER_ROLES.TEACHER, USER_ROLES.ADMINISTRATOR, USER_ROLES.SUPERADMIN],
      inputSchema: GenerateQuizSchema,
      handler: async (validated) => {
        return generateQuizQuestions(validated as GenerateQuizQuestionsInput);
      },
    },
    input
  );
}
