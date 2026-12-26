import mongoose from 'mongoose';

const AttemptSchema = new mongoose.Schema({
  quiz: { type: mongoose.Schema.Types.ObjectId, ref: 'Quiz', required: true },
  student: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  score: { type: Number, required: true, default: 0 },
  totalQuestions: { type: Number, required: true },
  startedAt: { type: Date },
  deadline: { type: Date },
  extraTimeMinutes: { type: Number, default: 0 },
  lastSavedAt: { type: Date },
  passwordVerified: { type: Boolean, default: false },
  completedAt: { type: Date },
  status: {
    type: String,
    enum: ['in_progress', 'completed', 'disqualified', 'pending_review'],
    default: 'completed',
  },
  answers: { type: Map, of: String, default: {} },
  feedback: { type: String },
  isArchived: { type: Boolean, default: false },
  archivedAt: { type: Date },
  archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  archiveReason: { type: String },
});

AttemptSchema.index(
  { quiz: 1, student: 1 },
  { unique: true, partialFilterExpression: { isArchived: false } }
);

export default mongoose.models.Attempt || mongoose.model('Attempt', AttemptSchema);
