'use server';

import { revalidatePath } from 'next/cache';
import dbConnect from '@/lib/mongoose';
import PlacementProfile from '@/models/PlacementProfile';
import PlacementDrive from '@/models/PlacementDrive';
import PlacementApplication from '@/models/PlacementApplication';
import { getSessionAction as getSession } from '@/app/actions/auth';
import { z } from 'zod';

import { createAction } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';
import { logger } from '@/lib/logger';

// ── STUDENT ACTIONS ──

export async function getPlacementProfileAction() {
  try {
    const session = await getSession();
    if (!session) throw new Error('Unauthorized');

    await dbConnect();
    const { resignPrivateCloudinaryUrl } = await import('@/lib/cloudinary-signing');
    let profile = await PlacementProfile.findOne({ student: session.id });
    
    if (!profile) {
      profile = await PlacementProfile.create({ student: session.id });
    }

    const dto = JSON.parse(JSON.stringify(profile));
    if (dto.resumeUrl) {
      dto.resumeUrl = resignPrivateCloudinaryUrl(dto.resumeUrl);
    }
    return dto;
  } catch (error: any) {
    logger.error('Error fetching placement profile', { error: error?.message });
    return null;
  }
}

const PlacementProfileUpdateSchema = z
  .object({
    personalDetails: z
      .object({
        tenthPercentage: z.number().min(0).max(100).optional(),
        twelfthPercentage: z.number().min(0).max(100).optional(),
        diplomaPercentage: z.number().min(0).max(100).optional(),
        gapYears: z.number().int().min(0).max(10).optional(),
      })
      .strict()
      .optional(),
    academicMetrics: z
      .object({
        currentCGPA: z.number().min(0).max(10).optional(),
        activeBacklogs: z.number().int().min(0).max(50).optional(),
        totalBacklogs: z.number().int().min(0).max(100).optional(),
        attendancePercentage: z.number().min(0).max(100).optional(),
      })
      .strict()
      .optional(),
    skills: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            level: z.enum(['beginner', 'intermediate', 'expert']).default('beginner'),
          })
          .strict()
      )
      .optional(),
    experience: z
      .array(
        z
          .object({
            title: z.string().min(1).max(120),
            company: z.string().min(1).max(120),
            type: z.enum(['internship', 'job', 'project']),
            startDate: z.union([z.string(), z.date()]),
            endDate: z.union([z.string(), z.date()]).optional(),
            description: z.string().max(2000).optional(),
          })
          .strict()
      )
      .optional(),
    certifications: z
      .array(
        z
          .object({
            name: z.string().min(1).max(150),
            organization: z.string().min(1).max(150),
            issueDate: z.union([z.string(), z.date()]),
            certificateUrl: z.string().url().optional().or(z.literal('')),
          })
          .strict()
      )
      .optional(),
    resumeUrl: z.string().url().optional().or(z.literal('')),
    status: z.enum(['active', 'placed', 'opted-out']).optional(),
    requestId: z.string().optional(),
  })
  .strict();

export async function updatePlacementProfileAction(data: any) {
  return createAction({
    name: 'updatePlacementProfileAction',
    allowedRoles: [USER_ROLES.STUDENT],
    inputSchema: PlacementProfileUpdateSchema,
    handler: async (validatedData, { user: session }) => {
      // Security: If student updates academics, reset verification status
      const updateData: Record<string, any> = { ...validatedData };
      if (validatedData.academicMetrics || validatedData.personalDetails) {
        updateData['academicMetrics.isVerified'] = false;
      }

      const profile = await PlacementProfile.findOneAndUpdate(
        { student: session!.id },
        { $set: updateData },
        { new: true, upsert: true }
      );

      revalidatePath('/student/placements');
      return { profile: JSON.parse(JSON.stringify(profile)) };
    }
  }, data);
}

export async function getEligibleDrivesAction() {
  try {
    const session = await getSession();
    if (!session) throw new Error('Unauthorized');

    await dbConnect();
    const profile = await PlacementProfile.findOne({ student: session.id });
    if (!profile) return [];

    // Basic eligibility check logic
    const drives = await PlacementDrive.find({ status: 'active' });
    
    const eligibleDrives = drives.map(drive => {
      const driveObj = drive.toObject();
      const isEligible = (
        profile.academicMetrics.currentCGPA >= drive.eligibility.minCGPA &&
        profile.academicMetrics.activeBacklogs <= drive.eligibility.maxActiveBacklogs &&
        profile.personalDetails.tenthPercentage >= drive.eligibility.minTenthPercentage &&
        profile.personalDetails.twelfthPercentage >= drive.eligibility.minTwelfthPercentage
      );
      
      return {
        ...JSON.parse(JSON.stringify(driveObj)),
        isEligible,
        reasons: isEligible ? [] : [
          profile.academicMetrics.currentCGPA < drive.eligibility.minCGPA ? 'Low CGPA' : null,
          profile.academicMetrics.activeBacklogs > drive.eligibility.maxActiveBacklogs ? 'Active Backlogs' : null,
          profile.personalDetails.tenthPercentage < drive.eligibility.minTenthPercentage ? 'Low 10th Marks' : null,
          profile.personalDetails.twelfthPercentage < drive.eligibility.minTwelfthPercentage ? 'Low 12th Marks' : null,
        ].filter(Boolean)
      };
    });

    return eligibleDrives;
  } catch (error) {
    logger.error('Error fetching eligible drives', { error: (error as any)?.message });
    return [];
  }
}

export async function applyToDriveAction(data: { driveId: string, requestId?: string }) {
  return createAction({
    name: 'applyToDriveAction',
    inputSchema: z.object({
      driveId: z.string(),
      requestId: z.string().optional(),
    }),
    allowedRoles: [USER_ROLES.STUDENT],
    handler: async ({ driveId }, { user: session }) => {
      const drive = await PlacementDrive.findById(driveId);
      if (!drive) throw new Error('Drive not found');

      const profile = await PlacementProfile.findOne({ student: session!.id });
      if (!profile) throw new Error('Placement profile not found');

      // Prevent duplicate applications
      const existing = await PlacementApplication.findOne({ student: session!.id, drive: driveId });
      if (existing) throw new Error('You have already applied for this recruitment drive.');

      // Re-verify eligibility on server (Full check)
      const isEligible = (
        profile.academicMetrics.currentCGPA >= drive.eligibility.minCGPA &&
        profile.academicMetrics.activeBacklogs <= drive.eligibility.maxActiveBacklogs &&
        profile.personalDetails.tenthPercentage >= drive.eligibility.minTenthPercentage &&
        profile.personalDetails.twelfthPercentage >= drive.eligibility.minTwelfthPercentage
      );

      if (!isEligible) throw new Error('You do not meet the full eligibility criteria for this drive.');

      const application = await PlacementApplication.create({
        student: session!.id,
        drive: driveId,
        status: 'applied'
      });

      revalidatePath('/student/placements');
      return { application: JSON.parse(JSON.stringify(application)) };
    }
  }, data);
}

// ── ADMIN / TPO ACTIONS ──

export async function createPlacementDriveAction(data: any) {
  try {
    const session = await getSession();
    if (!session || (session.role !== 'administrator' && session.role !== 'superadmin')) {
      throw new Error('Unauthorized');
    }

    await dbConnect();

    // Validation: Deadline must be before Drive Date
    if (new Date(data.deadline) > new Date(data.driveDate)) {
      throw new Error('Application deadline must be on or before the drive date.');
    }

    const drive = await PlacementDrive.create(data);
    
    revalidatePath('/admin/placements');
    return { success: true, drive: JSON.parse(JSON.stringify(drive)) };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function getAllApplicationsAction(driveId: string) {
  try {
    const session = await getSession();
    if (!session || (session.role !== 'administrator' && session.role !== 'superadmin')) {
      throw new Error('Unauthorized');
    }

    await dbConnect();
    const applications = await PlacementApplication.find({ drive: driveId })
      .populate({
        path: 'student',
        select: 'firstName lastName email enrollmentNumber'
      })
      .sort({ createdAt: -1 });

    return JSON.parse(JSON.stringify(applications));
  } catch (error) {
    logger.error('Error fetching applications', { error: (error as any)?.message });
    return [];
  }
}

export async function updateApplicationStatusAction(applicationId: string, status: string) {
  try {
    const session = await getSession();
    if (!session || (session.role !== 'administrator' && session.role !== 'superadmin')) {
      throw new Error('Unauthorized');
    }

    await dbConnect();
    await PlacementApplication.findByIdAndUpdate(applicationId, { status });
    revalidatePath('/admin/placements');
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function verifyStudentAcademicsAction(studentId: string, isVerified: boolean) {
  try {
    const session = await getSession();
    if (!session || (session.role !== 'administrator' && session.role !== 'superadmin')) {
      throw new Error('Unauthorized');
    }

    await dbConnect();
    await PlacementProfile.findOneAndUpdate(
      { student: studentId },
      { $set: { 'academicMetrics.isVerified': isVerified } }
    );
    
    revalidatePath('/admin/placements');
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}
