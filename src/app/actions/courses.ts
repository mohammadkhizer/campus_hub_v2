'use server';

import dbConnect from '@/lib/mongoose';
import CourseModel from '@/models/Course';
import NoteModel from '@/models/Note';
import QuizModel from '@/models/Quiz';
import AssignmentModel from '@/models/Assignment';
import SubmissionModel from '@/models/Submission';
import EnrollmentModel from '@/models/Enrollment';
import AnnouncementModel from '@/models/Announcement';
import { getSessionAction } from '@/app/actions/auth';
import { revalidatePath } from 'next/cache';
import { logger } from '@/lib/logger';
import { z } from 'zod';
import { toDTO } from '@/lib/dto';
import { sendEmail, generateUpdateTemplate } from '@/lib/mail-service';

/**
 * Helper to notify all students in classrooms assigned to a course
 */
export async function notifyStudentsInCourse(courseId: string, type: 'Assignment' | 'Quiz' | 'Note' | 'Announcement', title: string, description?: string) {
  try {
    const Classroom = (await import('@/models/Classroom')).default;
    const User = (await import('@/models/User')).default;
    
    // 1. Get Course Info
    const course = await CourseModel.findById(courseId).select('title').lean();
    if (!course) return;

    // 2. Find all classrooms mapped to this course
    const classrooms = await Classroom.find({ courses: courseId }).populate('students', 'email notificationPrefs').lean();
    
    // 3. Extract unique student emails (respect optional prefs for Note/Announcement; Quiz/Assignment are mandatory)
    const emails = new Set<string>();
    classrooms.forEach((cls: any) => {
      cls.students.forEach((student: any) => {
        if (!student.email) return;
        if (type === 'Note' && student.notificationPrefs?.notes === false) return;
        if (type === 'Announcement' && student.notificationPrefs?.announcements === false) return;
        emails.add(student.email);
      });
    });

    if (emails.size === 0) return;

    // 4. Send Email
    const recipientList = Array.from(emails);
    const html = generateUpdateTemplate(type, course.title, title, description);
    
    await sendEmail({
      to: recipientList,
      subject: `New ${type} in ${course.title}: ${title}`,
      html
    });

    logger.info('Student notifications sent', { courseId, type, recipientCount: recipientList.length });
  } catch (error: any) {
    logger.error('Failed to notify students', { error: error.message, courseId });
  }
}

const CourseSchema = z.object({
  title: z.string().min(3),
  code: z.string().min(2),
  description: z.string().min(10),
  thumbnail: z.string().url().optional().or(z.literal('')),
  faculty: z.string().length(24).nullable().optional(),
  targetLectures: z.number().min(0),
  targetAssessments: z.number().min(0),
  isPublished: z.boolean().default(false),
});

export async function getCourses() {
  try {
    const session = await getSessionAction();
    if (!session) return [];

    await dbConnect();
    
    let query: any = {};
    if (session.role === 'student') {
      // Find classrooms student belongs to
      const Classroom = (await import('@/models/Classroom')).default;
      const classrooms = await Classroom.find({ students: session.id }).lean();
      const courseIds = classrooms.reduce((acc: any[], curr: any) => {
        return [...acc, ...(curr.courses || [])];
      }, []);
      query = { _id: { $in: courseIds }, isPublished: true };
    } else if (session.role === 'teacher') {
      query = { faculty: session.id };
    } else if (['administrator', 'superadmin'].includes(session.role)) {
      query = {}; // View all
    }

    const courses = await CourseModel.find(query).sort({ createdAt: -1 }).lean();
    return toDTO<any>(courses);
  } catch (error) {
    logger.error('Error fetching courses:', { error: (error as any)?.message });
    return [];
  }
}

export async function getCourseDetail(courseId: string) {
  try {
    const session = await getSessionAction();
    if (!session) return null;

    await dbConnect();
    const course = await CourseModel.findById(courseId).lean();
    if (!course) return null;

    // Strict RBAC Access Check
    if (session.role === 'student') {
       if (!(course as any).isPublished) return null;
       const Classroom = (await import('@/models/Classroom')).default;
       const isAssigned = await Classroom.exists({ courses: course._id, students: session.id });
       if (!isAssigned) return null; // Forbidden
    } else if (session.role === 'teacher') {
       if (course.faculty?.toString() !== session.id) return null; // Forbidden
    } else if (!['administrator', 'superadmin'].includes(session.role)) {
       return null;
    }

    const [notes, quizzes, assignments, announcements] = await Promise.all([
      NoteModel.find({ course: courseId }).lean(),
      QuizModel.find({ course: courseId }).lean(),
      AssignmentModel.find({ course: courseId }).lean(),
      AnnouncementModel.find({ course: courseId }).sort({ createdAt: -1 }).lean(),
    ]);

    let facultyName = 'University Faculty';
    if (course.faculty) {
       const User = (await import('@/models/User')).default;
       const faculty = await User.findById(course.faculty).select('firstName lastName').lean();
       if (faculty) {
         facultyName = `${faculty.firstName} ${faculty.lastName}`;
       }
    }

    const isAuthorizedStaff =
      ['administrator', 'superadmin'].includes(session.role) ||
      (session.role === 'teacher' && course.faculty?.toString() === session.id);

    const sanitizedQuizzes = toDTO<any[]>(quizzes).map((q: any) => ({
      ...q,
      password: isAuthorizedStaff ? q.password : undefined,
      hasPassword: Boolean(q.password),
      questions: (q.questions || []).map((question: any) => ({
        ...question,
        correctAnswer: isAuthorizedStaff ? question.correctAnswer : undefined,
        explanation: isAuthorizedStaff ? question.explanation : undefined,
      })),
    }));

    // High-performance mapping for clean client-side hydration
    const courseDetail = {
      ...toDTO<any>(course),
      facultyName,
      notes: toDTO<any>(notes),
      quizzes: sanitizedQuizzes,
      assignments: toDTO<any>(assignments),
      announcements: toDTO<any>(announcements),
    };

    return courseDetail;
  } catch (error: any) {
    logger.error('Error fetching course detail:', { error: (error as any)?.message });
    return null;
  }
}

export async function createCourse(data: any) {
  try {
    const session = await getSessionAction();
    if (!['administrator', 'superadmin'].includes(session?.role || '')) {
      logger.security('Unauthorized course creation attempt', { adminEmail: session?.email });
      return { success: false, error: "Only administrators can establish new courses." };
    }
    
    await dbConnect();
    
    const validated = CourseSchema.safeParse({
      ...data,
      targetLectures: Number(data.targetLectures) || 0,
      targetAssessments: Number(data.targetAssessments) || 0,
    });

    if (!validated.success) {
      return { success: false, error: "Invalid data: " + validated.error.errors[0].message };
    }

    const course = await CourseModel.create(validated.data);
    
    logger.info('Course created', { courseId: course._id, adminEmail: session?.email });
    revalidatePath('/admin');
    revalidatePath('/courses');
    
    return { success: true, id: course._id.toString() };
  } catch (error: any) {
    logger.error('createCourse error', { error: error.message });
    logger.error('Server Action Error (createCourse):', { error: (error as any)?.message });
    
    // Handle Mongoose duplicate key error (code 11000)
    if (error.code === 11000) {
      return { success: false, error: "Course Code already exists. Please use a unique code." };
    }
    
    // Handle Validation Errors
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map((err: any) => err.message);
      return { success: false, error: messages.join(', ') };
    }

    return { success: false, error: error.message || "An unexpected server error occurred." };
  }
}

export async function updateCourseStatus(courseId: string, isPublished: boolean) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'superadmin'].includes(session.role)) {
      return { success: false, error: 'Unauthorized' };
    }
    await dbConnect();
    await CourseModel.findByIdAndUpdate(courseId, { isPublished });
    revalidatePath(`/admin`);
    revalidatePath(`/courses/${courseId}`);
    return { success: true };
  } catch (error) {
    logger.error('Error updating course status:', { error: (error as any)?.message });
    return { success: false };
  }
}

export async function saveNote(data: { courseId: string; title: string; description?: string; fileUrl: string }) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) {
      return { success: false, error: "Unauthorized" };
    }
    
    await dbConnect();
    const course = await CourseModel.findById(data.courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) {
      return { success: false, error: "You are not authorized to add materials to this course." };
    }

    await NoteModel.create({ ...data, course: data.courseId, fileType: 'pdf' });
    
    // Background notification
    notifyStudentsInCourse(data.courseId, 'Note', data.title, data.description);

    revalidatePath(`/courses/${data.courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error saving note:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Unknown error" };
  }
}

export async function saveAnnouncement(data: { courseId: string; title: string; content: string; attachmentUrl?: string; adminId: string }) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) {
      return { success: false, error: "Unauthorized" };
    }

    await dbConnect();
    const course = await CourseModel.findById(data.courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) {
      return { success: false, error: "You are not authorized to post announcements to this course." };
    }

    await AnnouncementModel.create({ ...data, course: data.courseId, postedBy: session.id });
    
    // Background notification
    notifyStudentsInCourse(data.courseId, 'Announcement', data.title, data.content);

    revalidatePath(`/courses/${data.courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error saving announcement:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Unknown error" };
  }
}

export async function saveAssignment(data: { courseId: string; title: string; description: string; deadline: Date; attachmentUrl?: string }) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) {
      return { success: false, error: "Unauthorized" };
    }

    await dbConnect();
    const course = await CourseModel.findById(data.courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) {
      return { success: false, error: "You are not authorized to create assignments for this course." };
    }

    await AssignmentModel.create({ ...data, course: data.courseId });
    
    // Background notification
    notifyStudentsInCourse(data.courseId, 'Assignment', data.title, data.description);

    revalidatePath(`/courses/${data.courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error saving assignment:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Unknown error" };
  }
}

export async function submitAssignment(data: { assignmentId: string; studentId: string; studentName: string; fileUrl: string }) {
  try {
    const session = await getSessionAction();
    if (!session || session.role !== 'student') {
      return { success: false, error: "Unauthorized" };
    }

    await dbConnect();
    
    const assignment = await AssignmentModel.findById(data.assignmentId).lean();
    if (!assignment) {
      return { success: false, error: "Assignment not found" };
    }

    const Classroom = (await import('@/models/Classroom')).default;
    const isEnrolled = await Classroom.exists({ courses: (assignment as any).course, students: session.id });
    if (!isEnrolled) {
      return { success: false, error: "You are not enrolled in this course." };
    }

    const now = new Date();
    const deadline = new Date(assignment.deadline);

    if (now > deadline) {
      return { success: false, error: "The deadline for this assignment has passed. Submissions are no longer accepted." };
    }

    await SubmissionModel.create({
      ...data,
      assignment: data.assignmentId,
      student: session.id,
      studentName: `${session.firstName} ${session.lastName}`,
    });
    return { success: true };
  } catch (error: any) {
    logger.error('Error submitting assignment:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Failed to submit assignment" };
  }
}

export async function getSubmissions(assignmentId: string) {
  try {
    const session = await getSessionAction();
    if (!session) return [];

    await dbConnect();
    if (session.role === 'student') {
      const subs = await SubmissionModel.find({ assignment: assignmentId, student: session.id }).sort({ createdAt: -1 }).lean();
      return toDTO<any>(subs);
    }
    if (session.role === 'teacher') {
      const assignment = await AssignmentModel.findById(assignmentId).select('course').lean();
      if (!assignment) return [];
      const course = await CourseModel.findById((assignment as any).course).select('faculty').lean();
      if (!course || (course as any).faculty?.toString() !== session.id) return [];
    } else if (!['administrator', 'superadmin'].includes(session.role)) {
      return [];
    }

    const submissions = await SubmissionModel.find({ assignment: assignmentId }).sort({ createdAt: -1 }).lean();
    return toDTO<any>(submissions);
  } catch (error) {
    logger.error('Error fetching submissions:', { error: (error as any)?.message });
    return [];
  }
}

export async function gradeSubmission(submissionId: string, grade: string, feedback: string) {
  try {
    const session = await getSessionAction();
    if (!session || !['teacher', 'administrator', 'superadmin'].includes(session.role)) {
      return { success: false, error: "Unauthorized" };
    }
    await dbConnect();
    if (session.role === 'teacher') {
      const sub = await SubmissionModel.findById(submissionId).select('assignment').lean();
      if (!sub) return { success: false, error: "Submission not found" };
      const assignment = await AssignmentModel.findById((sub as any).assignment).select('course').lean();
      const course = assignment ? await CourseModel.findById((assignment as any).course).select('faculty').lean() : null;
      if (!course || (course as any).faculty?.toString() !== session.id) {
        return { success: false, error: "Unauthorized" };
      }
    }
    await SubmissionModel.findByIdAndUpdate(submissionId, { grade, feedback, status: 'graded' });
    return { success: true };
  } catch (error) {
    logger.error('Error grading submission:', { error: (error as any)?.message });
    return { success: false };
  }
}

export async function enrollInCourse(courseId: string, studentId: string) {
  try {
    const session = await getSessionAction();
    if (!session || !['student', 'superadmin'].includes(session.role)) {
      return { success: false, error: "Only students can enroll in courses." };
    }
    const targetStudentId = session.role === 'student' ? session.id : studentId;

    await dbConnect();
    await EnrollmentModel.create({ course: courseId, student: targetStudentId });
    revalidatePath(`/courses/${courseId}`);
    return { success: true };
  } catch (error) {
    logger.error('Error enrolling in course:', { error: (error as any)?.message });
    return { success: false };
  }
}

export async function getEnrolledCourses(studentId: string) {
  try {
    const session = await getSessionAction();
    if (!session) return [];
    if (session.role === 'student' && studentId !== session.id) return [];

    await dbConnect();
    const enrollments = await EnrollmentModel.find({ student: studentId }).lean();
    const courseIds = enrollments.map((e: any) => e.course);
    const courses = await CourseModel.find({ _id: { $in: courseIds } }).lean();
    return toDTO<any>(courses);
  } catch (error) {
    logger.error('Error fetching enrolled courses:', { error: (error as any)?.message });
    return [];
  }
}

export async function checkEnrollment(courseId: string, studentId: string) {
  try {
    const session = await getSessionAction();
    if (!session) return false;
    const targetStudentId = session.role === 'student' ? session.id : studentId;

    await dbConnect();
    const Classroom = (await import('@/models/Classroom')).default;
    const assigned = await Classroom.exists({ courses: courseId, students: targetStudentId });
    if (assigned) return true;
    const enrollment = await EnrollmentModel.findOne({ course: courseId, student: targetStudentId });
    return !!enrollment;
  } catch (error) {
    logger.error('Error checking enrollment:', { error: (error as any)?.message });
    return false;
  }
}

export async function updateCourse(courseId: string, data: any) {
  try {
    const session = await getSessionAction();
    if (!['administrator', 'superadmin'].includes(session?.role || '')) {
      return { success: false, error: "Only administrators can modify course settings." };
    }
    
    await dbConnect();
    // Clean data
    const cleanData = {
      ...data,
      faculty: data.faculty === '' ? null : data.faculty,
      targetLectures: Number(data.targetLectures) || 0,
      targetAssessments: Number(data.targetAssessments) || 0,
    };
    
    await CourseModel.findByIdAndUpdate(courseId, cleanData);
    revalidatePath('/admin');
    revalidatePath(`/courses/${courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Server Action Error (updateCourse):', { error: (error as any)?.message });
    if (error.code === 11000) {
      return { success: false, error: "Course Code already exists." };
    }
    return { success: false, error: error.message || "Failed to update course." };
  }
}

export async function deleteCourse(courseId: string) {
  try {
    const session = await getSessionAction();
    if (!['administrator', 'superadmin'].includes(session?.role || '')) {
      return { success: false, error: "Only administrators can remove courses from the library." };
    }
    
    await dbConnect();
    // Also delete associated notes, quizzes, etc. to maintain database health
    await Promise.all([
      CourseModel.findByIdAndDelete(courseId),
      NoteModel.deleteMany({ course: courseId }),
      QuizModel.deleteMany({ course: courseId }),
      AssignmentModel.deleteMany({ course: courseId }),
      EnrollmentModel.deleteMany({ course: courseId })
    ]);
    
    revalidatePath('/admin');
    revalidatePath('/courses');
    return { success: true };
  } catch (error) {
    logger.error('Error deleting course:', { error: (error as any)?.message });
    return { success: false };
  }
}

// ======================= CRUD For Notes =======================
export async function updateNote(noteId: string, data: { courseId: string; title: string; description?: string; fileUrl?: string }) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) return { success: false, error: "Unauthorized" };
    
    await dbConnect();
    const course = await CourseModel.findById(data.courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) return { success: false, error: "Unauthorized" };

    await NoteModel.findByIdAndUpdate(noteId, data);
    revalidatePath(`/courses/${data.courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error updating note:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Failed to update note" };
  }
}

export async function deleteNote(noteId: string, courseId: string) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) return { success: false, error: "Unauthorized" };
    
    await dbConnect();
    const course = await CourseModel.findById(courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) return { success: false, error: "Unauthorized" };

    await NoteModel.findByIdAndDelete(noteId);
    revalidatePath(`/courses/${courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error deleting note:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Failed to delete note" };
  }
}

// ======================= CRUD For Announcements =======================
export async function updateAnnouncement(annId: string, data: { courseId: string; title: string; content: string; attachmentUrl?: string }) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) return { success: false, error: "Unauthorized" };
    
    await dbConnect();
    const course = await CourseModel.findById(data.courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) return { success: false, error: "Unauthorized" };

    await AnnouncementModel.findByIdAndUpdate(annId, data);
    revalidatePath(`/courses/${data.courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error updating announcement:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Failed to update announcement" };
  }
}

export async function deleteAnnouncement(annId: string, courseId: string) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) return { success: false, error: "Unauthorized" };
    
    await dbConnect();
    const course = await CourseModel.findById(courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) return { success: false, error: "Unauthorized" };

    await AnnouncementModel.findByIdAndDelete(annId);
    revalidatePath(`/courses/${courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error deleting announcement:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Failed to delete announcement" };
  }
}

// ======================= CRUD For Assignments =======================
export async function updateAssignment(assignmentId: string, data: { courseId: string; title: string; description: string; deadline: Date; attachmentUrl?: string }) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) return { success: false, error: "Unauthorized" };
    
    await dbConnect();
    const course = await CourseModel.findById(data.courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) return { success: false, error: "Unauthorized" };

    await AssignmentModel.findByIdAndUpdate(assignmentId, data);
    revalidatePath(`/courses/${data.courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error updating assignment:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Failed to update assignment" };
  }
}

export async function deleteAssignment(assignmentId: string, courseId: string) {
  try {
    const session = await getSessionAction();
    if (!session || !['administrator', 'teacher', 'superadmin'].includes(session.role)) return { success: false, error: "Unauthorized" };
    
    await dbConnect();
    const course = await CourseModel.findById(courseId).lean();
    if (!course || (session.role === 'teacher' && course.faculty?.toString() !== session.id)) return { success: false, error: "Unauthorized" };

    await AssignmentModel.findByIdAndDelete(assignmentId);
    await SubmissionModel.deleteMany({ assignment: assignmentId }); // Cascade delete submissions
    revalidatePath(`/courses/${courseId}`);
    return { success: true };
  } catch (error: any) {
    logger.error('Error deleting assignment:', { error: (error as any)?.message });
    return { success: false, error: error.message || "Failed to delete assignment" };
  }
}
