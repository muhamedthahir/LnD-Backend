const pool = require('../config/db');
const ExcelJS = require('exceljs');
const Assessment = require('../models/Assessment');
const AssessmentSegment = require('../models/AssessmentSegment');
const ProgrammingQuestion = require('../models/ProgrammingQuestion');
const AssessmentAdministrator = require('../models/AssessmentAdministrator');
const AssessmentUserMapping = require('../models/AssessmentUserMapping');
const assessmentInvitation = require('../services/assessmentInvitationService');
const MCQSubmission = require('../models/MCQSubmission');
const ProgrammingSubmission = require('../models/ProgrammingSubmission');
const {
  TimingConfig,
  ProctoringConfig,
  ScoringConfig,
  QuestionConfig,
  AccessConfig,
  RandomFetchCriteria,
  SegmentProgrammingQuestion,
  SegmentMCQQuestion,
  AssessmentSegmentProgress,
  UserQuestionAssignment,
  ProctoringLog
} = require('../models/AssessmentConfigs');
const { outputsMatch } = require('../utils/outputCompare');
const { resolveSegmentQuestionWeight, resolveProgrammingObtainedScore, computeMappingTotalScore } = require('../utils/assessmentScoring');
const { loadQuestionsForSegmentTake } = require('../utils/assessmentTakeLoader');
const { isAssessmentExpired, isAssessmentNotStartedYet, elapsedSecondsSinceWallClock } = require('../utils/assessmentConfigUtils');
const {
  gradeProgrammingSubmissionForAssessment,
  autoGradeSavedDraftsForMapping,
  regradeSavedDraftsForAdministrator
} = require('../services/programmingEvaluationService');

const formatLabel = (value) => {
  if (!value) return '';
  return value
    .toString()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (match) => match.toUpperCase());
};

/** Proctoring flags from MySQL may be 0/1; default to enabled when unset. */
const isConfigFlagEnabled = (value, defaultEnabled = true) => {
  if (value === undefined || value === null) return defaultEnabled;
  return value === true || value === 1 || value === '1';
};

// Option text may be authored as rich text (e.g. "<div>WME</div>"). Strip tags so
// the "Answer Given" cell shows clean text in reports / the result page.
const stripHtml = (value) =>
  typeof value === 'string' ? value.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim() : value;

const isBooleanLikeKey = (key) => /(enabled|enable|allow|is_|_required|mandatory|disable|auto_|random)/i.test(key);

// Basic IP allow-list check. `restriction` is a comma-separated list of IPs or prefixes
// (e.g. "203.0.113.4, 192.168.1."). Empty restriction means "allow all".
const isIpAllowed = (clientIp, restriction) => {
  if (!restriction || !String(restriction).trim()) return true;
  if (!clientIp) return false;
  // Normalize IPv4-mapped IPv6 (::ffff:127.0.0.1) to plain IPv4
  const ip = String(clientIp).replace(/^::ffff:/i, '').trim();
  return String(restriction)
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .some(entry => ip === entry || ip.startsWith(entry));
};

const formatDateTime = (value) => {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (num) => num.toString().padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const formatDurationMinutes = (value) => {
  if (value === null || value === undefined || value === '') return '';
  const totalSeconds = Number(value);
  if (Number.isNaN(totalSeconds)) return value;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }
  return `${totalMinutes}m`;
};

// Format a millisecond duration as MM:SS:mmm (minutes:seconds:milliseconds).
// Minutes are not capped at 60 so long durations stay readable (e.g. 75:04:200).
const formatDurationMs = (value) => {
  if (value === null || value === undefined || value === '') return '';
  const totalMs = Number(value);
  if (Number.isNaN(totalMs)) return '';
  const ms = Math.max(0, Math.round(totalMs));
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;
  const pad = (n, len = 2) => n.toString().padStart(len, '0');
  return `${pad(minutes)}:${pad(seconds)}:${pad(millis, 3)}`;
};

const formatConfigValue = (key, value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if ((value === 0 || value === 1) && isBooleanLikeKey(key)) {
    return value === 1 ? 'Yes' : 'No';
  }
  if (/(date|time|timestamp)/i.test(key)) {
    return formatDateTime(value);
  }
  return value;
};

const appendConfigSection = (rows, title, config, sections) => {
  if (!config) return;
  const headerRow = rows.length;
  rows.push([title]);
  const startRow = rows.length;
  Object.entries(config).forEach(([key, value]) => {
    if (['id', 'assessment_administrator_id', 'created_at', 'last_updated_at'].includes(key)) {
      return;
    }
    rows.push([formatLabel(key), formatConfigValue(key, value)]);
  });
  const endRow = rows.length - 1;
  sections.push({ headerRow, startRow, endRow });
  rows.push([]);
};

// =====================================================
// ASSESSMENT CRUD
// =====================================================

/**
 * Create a new assessment
 */
const createAssessment = async (req, res) => {
  try {
    const { title, description, institution_id, topic_id, tags } = req.body;

    if (typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: 'Title is required' });
    }

    const assessment = await Assessment.create({
      title: title.trim(),
      description,
      institution_id: req.assessmentInstitutionId ?? institution_id,
      topic_id,
      created_by: req.user.id
    });

    res.status(201).json({
      message: 'Assessment created successfully',
      assessment
    });
  } catch (error) {
    console.error('Error creating assessment:', error);
    res.status(500).json({ error: error.message || 'Failed to create assessment' });
  }
};

/**
 * Get all assessments with pagination
 */
const getAssessments = async (req, res) => {
  try {
    const { search, status, institution_id, topic_id, page = 1, pageSize = 10 } = req.query;

    const result = await Assessment.getAllPaginated({
      search,
      status,
      institution_id: req.assessmentInstitutionId ?? institution_id,
      topic_id,
      page: parseInt(page),
      pageSize: parseInt(pageSize)
    });

    res.json(result);
  } catch (error) {
    console.error('Error fetching assessments:', error);
    res.status(500).json({ error: 'Failed to fetch assessments' });
  }
};

/**
 * Get single assessment by ID
 */
const getAssessment = async (req, res) => {
  try {
    const { id } = req.params;
    const assessment = await Assessment.getWithSegments(id);

    if (!assessment) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // Get statistics
    const statistics = await Assessment.getStatistics(id);
    assessment.statistics = statistics;

    res.json(assessment);
  } catch (error) {
    console.error('Error fetching assessment:', error);
    res.status(500).json({ error: 'Failed to fetch assessment' });
  }
};

/**
 * Update assessment
 */
const updateAssessment = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, institution_id, topic_id, status } = req.body;

    const assessment = await Assessment.findById(id);
    if (!assessment) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    await Assessment.update(id, {
      title,
      description,
      institution_id: req.assessmentInstitutionId ?? institution_id,
      topic_id,
      status,
      last_updated_by: req.user.id
    });

    res.json({ message: 'Assessment updated successfully' });
  } catch (error) {
    console.error('Error updating assessment:', error);
    res.status(500).json({ error: 'Failed to update assessment' });
  }
};

/**
 * Delete assessment
 */
const deleteAssessment = async (req, res) => {
  try {
    const { id } = req.params;

    const assessment = await Assessment.findById(id);
    if (!assessment) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    await Assessment.delete(id);
    res.json({ message: 'Assessment deleted successfully' });
  } catch (error) {
    console.error('Error deleting assessment:', error);
    res.status(500).json({ error: 'Failed to delete assessment' });
  }
};

/**
 * Update assessment status
 */
const updateAssessmentStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['DRAFT', 'PUBLISHED', 'ARCHIVED'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    if (status === 'PUBLISHED') {
      const segments = await AssessmentSegment.getByAssessmentId(id);
      if (!segments.length) return res.status(400).json({ error: 'Add at least one segment before publishing' });
      for (const segment of segments) {
        if (segment.question_source === 'BANK') {
          const [[bank]] = await pool.execute('SELECT id FROM question_banks WHERE id = ?', [segment.question_bank_id]);
          if (!bank) return res.status(400).json({ error: `Choose a question bank for ${segment.name}` });
        } else if (segment.question_source === 'POOL' && !Number(segment.programming_question_count) && !Number(segment.mcq_question_count)) {
          return res.status(400).json({ error: `Add questions to ${segment.name} before publishing` });
        }
      }
    }

    await Assessment.updateStatus(id, status, req.user.id);
    res.json({ message: 'Assessment status updated successfully' });
  } catch (error) {
    console.error('Error updating assessment status:', error);
    res.status(500).json({ error: 'Failed to update assessment status' });
  }
};

/**
 * Duplicate assessment
 */
const duplicateAssessment = async (req, res) => {
  try {
    const { id } = req.params;

    const newAssessment = await Assessment.duplicate(id, req.user.id);
    if (!newAssessment) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    res.status(201).json({
      message: 'Assessment duplicated successfully',
      assessment: newAssessment
    });
  } catch (error) {
    console.error('Error duplicating assessment:', error);
    res.status(500).json({ error: 'Failed to duplicate assessment' });
  }
};

// =====================================================
// SEGMENT CRUD
// =====================================================

/**
 * Create segment
 */
const validateSegmentFields = async (data, institutionId, current = {}) => {
  if (data.name !== undefined && (typeof data.name !== 'string' || !data.name.trim())) return 'Segment name is required';
  if (data.segment_duration !== undefined && (!Number.isSafeInteger(data.segment_duration) || data.segment_duration <= 0 || data.segment_duration % 60 !== 0)) {
    return 'Segment duration must be a positive whole number of minutes';
  }
  const source = data.question_source ?? current.question_source ?? 'POOL';
  if (!['POOL', 'BANK'].includes(source)) return 'Invalid question source';
  if (source === 'BANK') {
    const bankId = data.question_bank_id ?? current.question_bank_id;
    if (!/^\d+$/.test(String(bankId))) return 'Select a question bank';
    const [[bank]] = await pool.execute('SELECT institution_id FROM question_banks WHERE id = ?', [bankId]);
    if (!bank || (institutionId != null && Number(institutionId) !== Number(bank.institution_id))) return 'Question bank is unavailable';
  }
  return null;
};

const createSegment = async (req, res) => {
  try {
    const { assessment_id, name, description, segment_duration, allow_back_navigation, is_locked, question_source, question_bank_id, allowed_language_ids } = req.body;

    if (!assessment_id || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Assessment ID and name are required' });
    }

    const validation = await validateSegmentFields(req.body, req.assessmentInstitutionId);
    if (validation) return res.status(400).json({ error: validation });
    const segment = await AssessmentSegment.create({
      assessment_id,
      name: name.trim(),
      description,
      segment_duration: segment_duration ?? 1800,
      allow_back_navigation,
      is_locked,
      question_source,
      question_bank_id: question_source === 'BANK' ? question_bank_id : null,
      allowed_language_ids,
      created_by: req.user.id
    });

    res.status(201).json({
      message: 'Segment created successfully',
      segment
    });
  } catch (error) {
    console.error('Error creating segment:', error);
    res.status(500).json({ error: 'Failed to create segment' });
  }
};

/**
 * Get segments for an assessment
 */
const getSegments = async (req, res) => {
  try {
    const { assessment_id } = req.params;
    const segments = await AssessmentSegment.getByAssessmentId(assessment_id);
    res.json(segments);
  } catch (error) {
    console.error('Error fetching segments:', error);
    res.status(500).json({ error: 'Failed to fetch segments' });
  }
};

/**
 * Get single segment with questions
 */
const getSegment = async (req, res) => {
  try {
    const { id } = req.params;
    const segment = await AssessmentSegment.getWithQuestions(id);

    if (!segment) {
      return res.status(404).json({ error: 'Segment not found' });
    }

    res.json(segment);
  } catch (error) {
    console.error('Error fetching segment:', error);
    res.status(500).json({ error: 'Failed to fetch segment' });
  }
};

/**
 * Update segment
 */
const updateSegment = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, segment_duration, allow_back_navigation, is_locked, negative_marking_enabled, question_source, question_bank_id, allowed_language_ids } = req.body;

    const current = await AssessmentSegment.findById(id);
    if (!current) return res.status(404).json({ error: 'Segment not found' });
    const validation = await validateSegmentFields(req.body, req.assessmentInstitutionId, current);
    if (validation) return res.status(400).json({ error: validation });

    await AssessmentSegment.update(id, {
      name: name?.trim(),
      description,
      segment_duration,
      allow_back_navigation,
      is_locked,
      negative_marking_enabled,
      question_source,
      question_bank_id,
      allowed_language_ids
    });

    res.json({ message: 'Segment updated successfully' });
  } catch (error) {
    console.error('Error updating segment:', error);
    res.status(500).json({ error: 'Failed to update segment' });
  }
};

/**
 * Delete segment
 */
const deleteSegment = async (req, res) => {
  try {
    const { id } = req.params;
    await AssessmentSegment.delete(id);
    res.json({ message: 'Segment deleted successfully' });
  } catch (error) {
    console.error('Error deleting segment:', error);
    res.status(500).json({ error: 'Failed to delete segment' });
  }
};

/**
 * Reorder segment
 */
const reorderSegment = async (req, res) => {
  try {
    const { id } = req.params;
    const { direction } = req.body;

    if (!['up', 'down'].includes(direction)) {
      return res.status(400).json({ error: 'Invalid direction' });
    }

    await AssessmentSegment.reorder(id, direction);
    res.json({ message: 'Segment reordered successfully' });
  } catch (error) {
    console.error('Error reordering segment:', error);
    res.status(500).json({ error: 'Failed to reorder segment' });
  }
};

// =====================================================
// SEGMENT QUESTIONS
// =====================================================

/**
 * Add programming question to segment
 */
const addProgrammingQuestion = async (req, res) => {
  try {
    const { segment_id, assessment_segment_id, question_id, programming_question_ids, weightage_override = null, is_mandatory } = req.body;

    // Support both single and bulk add
    const segmentId = segment_id || assessment_segment_id;
    const segment = await AssessmentSegment.findById(segmentId);
    if (!segment) return res.status(404).json({ error: 'Segment not found' });
    if (segment.question_source === 'BANK') return res.status(400).json({ error: 'Cannot add pool questions to a bank segment' });
    const ids = programming_question_ids ?? [question_id];
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !/^\d+$/.test(String(id)))) {
      return res.status(400).json({ error: 'Invalid question selection' });
    }
    if (req.assessmentInstitutionId != null) {
      const uniqueIds = [...new Set(ids.map(String))];
      const [allowed] = await pool.execute(
        `SELECT q.id FROM questions q JOIN question_banks b ON q.question_bank_id = b.id WHERE b.institution_id = ? AND q.id IN (${uniqueIds.map(() => '?').join(',')})`,
        [req.assessmentInstitutionId, ...uniqueIds]
      );
      if (allowed.length !== uniqueIds.length) return res.status(403).json({ error: 'Question access denied' });
    }

    
    // If programming_question_ids array is provided, do bulk add
    if (programming_question_ids && Array.isArray(programming_question_ids)) {
      const results = [];
      const errors = [];
      
      for (const qId of programming_question_ids) {
        try {
          const id = await SegmentProgrammingQuestion.add({
            assessment_segment_id: segmentId,
            question_id: qId,
            weightage_override: weightage_override !== undefined ? weightage_override : null,
            is_mandatory: is_mandatory !== undefined ? is_mandatory : true
          });
          results.push(id);
        } catch (error) {
          if (error.code !== 'ER_DUP_ENTRY') {
            errors.push({ question_id: qId, error: error.message });
          }
        }
      }
      
      if (errors.length > 0 && results.length === 0) {
        return res.status(500).json({ error: 'Failed to add questions', errors });
      }
      
      return res.status(201).json({
        message: `Added ${results.length} question(s) successfully${errors.length > 0 ? `, ${errors.length} failed` : ''}`,
        added: results.length,
        failed: errors.length,
        ids: results
      });
    }
    
    // Single question add (original behavior)
    const id = await SegmentProgrammingQuestion.add({
      assessment_segment_id: segmentId,
      question_id,
      weightage_override: weightage_override !== undefined ? weightage_override : null,
      is_mandatory: is_mandatory !== undefined ? is_mandatory : true
    });

    res.status(201).json({
      message: 'Question added successfully',
      id
    });
  } catch (error) {
    console.error('Error adding programming question:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ error: 'Question already exists in segment' });
    }
    res.status(500).json({ error: 'Failed to add question' });
  }
};

/**
 * Remove programming question from segment
 */
const removeProgrammingQuestion = async (req, res) => {
  try {
    const { segment_id, question_id } = req.params;
    await SegmentProgrammingQuestion.remove(segment_id, question_id);
    res.json({ message: 'Question removed successfully' });
  } catch (error) {
    console.error('Error removing programming question:', error);
    res.status(500).json({ error: 'Failed to remove question' });
  }
};

/**
 * Add MCQ question to segment
 */
const addMCQQuestion = async (req, res) => {
  try {
    const { segment_id, assessment_segment_id, question_id, mcq_question_ids, weightage_override = null, is_mandatory } = req.body;

    // Support both single and bulk add
    const segmentId = segment_id || assessment_segment_id;
    const segment = await AssessmentSegment.findById(segmentId);
    if (!segment) return res.status(404).json({ error: 'Segment not found' });
    if (segment.question_source === 'BANK') return res.status(400).json({ error: 'Cannot add pool questions to a bank segment' });
    const ids = mcq_question_ids ?? [question_id];
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !/^\d+$/.test(String(id)))) {
      return res.status(400).json({ error: 'Invalid question selection' });
    }
    if (req.assessmentInstitutionId != null) {
      const uniqueIds = [...new Set(ids.map(String))];
      const [allowed] = await pool.execute(
        `SELECT q.id FROM questions q JOIN question_banks b ON q.question_bank_id = b.id WHERE b.institution_id = ? AND q.id IN (${uniqueIds.map(() => '?').join(',')})`,
        [req.assessmentInstitutionId, ...uniqueIds]
      );
      if (allowed.length !== uniqueIds.length) return res.status(403).json({ error: 'Question access denied' });
    }

    
    // If mcq_question_ids array is provided, do bulk add
    if (mcq_question_ids && Array.isArray(mcq_question_ids)) {
      const results = [];
      const errors = [];
      
      for (const qId of mcq_question_ids) {
        try {
          const id = await SegmentMCQQuestion.add({
            assessment_segment_id: segmentId,
            question_id: qId,
            weightage_override: weightage_override !== undefined ? weightage_override : null,
            is_mandatory: is_mandatory !== undefined ? is_mandatory : true
          });
          results.push(id);
        } catch (error) {
          if (error.code !== 'ER_DUP_ENTRY') {
            errors.push({ question_id: qId, error: error.message });
          }
        }
      }
      
      if (errors.length > 0 && results.length === 0) {
        return res.status(500).json({ error: 'Failed to add questions', errors });
      }
      
      return res.status(201).json({
        message: `Added ${results.length} question(s) successfully${errors.length > 0 ? `, ${errors.length} failed` : ''}`,
        added: results.length,
        failed: errors.length,
        ids: results
      });
    }
    
    // Single question add (original behavior)
    const id = await SegmentMCQQuestion.add({
      assessment_segment_id: segmentId,
      question_id,
      weightage_override: weightage_override !== undefined ? weightage_override : null,
      is_mandatory: is_mandatory !== undefined ? is_mandatory : true
    });

    res.status(201).json({
      message: 'MCQ question added successfully',
      id
    });
  } catch (error) {
    console.error('Error adding MCQ question:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ error: 'Question already exists in segment' });
    }
    res.status(500).json({ error: 'Failed to add MCQ question' });
  }
};

/**
 * Remove MCQ question from segment
 */
const removeMCQQuestion = async (req, res) => {
  try {
    const { segment_id, question_id } = req.params;
    await SegmentMCQQuestion.remove(segment_id, question_id);
    res.json({ message: 'MCQ question removed successfully' });
  } catch (error) {
    console.error('Error removing MCQ question:', error);
    res.status(500).json({ error: 'Failed to remove MCQ question' });
  }
};

/**
 * Update programming question in segment (override score, marks, etc.)
 */
const updateProgrammingQuestion = async (req, res) => {
  try {
    const { segment_id, question_id } = req.params;
    const updateData = req.body;

    await SegmentProgrammingQuestion.update(
      parseInt(segment_id),
      parseInt(question_id),
      updateData
    );

    res.json({ message: 'Question updated successfully' });
  } catch (error) {
    console.error('Error updating programming question:', error);
    res.status(500).json({ error: 'Failed to update question' });
  }
};

/**
 * Update MCQ question in segment (override score, marks, etc.)
 */
const updateMCQQuestion = async (req, res) => {
  try {
    const { segment_id, question_id } = req.params;
    const updateData = req.body;

    await SegmentMCQQuestion.update(
      parseInt(segment_id),
      parseInt(question_id),
      updateData
    );

    res.json({ message: 'Question updated successfully' });
  } catch (error) {
    console.error('Error updating MCQ question:', error);
    res.status(500).json({ error: 'Failed to update question' });
  }
};

// =====================================================
// ADMINISTRATOR CRUD
// =====================================================

/**
 * Create administrator configuration
 */
const createAdministrator = async (req, res) => {
  try {
    const { adminData, configData } = req.body;

    if (!adminData.assessment_id || !adminData.display_name) {
      return res.status(400).json({ error: 'Assessment ID and display name are required' });
    }

    adminData.created_by = req.user.id;

    const administrator = await AssessmentAdministrator.create(adminData, configData);

    res.status(201).json({
      message: 'Administrator configuration created successfully',
      administrator
    });
  } catch (error) {
    console.error('Error creating administrator:', error);
    res.status(500).json({ error: 'Failed to create administrator configuration' });
  }
};

/**
 * Get administrators for an assessment
 */
const getAdministrators = async (req, res) => {
  try {
    const { assessment_id } = req.params;
    const administrators = await AssessmentAdministrator.getByAssessmentId(assessment_id);
    res.json(administrators);
  } catch (error) {
    console.error('Error fetching administrators:', error);
    res.status(500).json({ error: 'Failed to fetch administrators' });
  }
};

/**
 * Get single administrator with all configs
 */
const getAdministrator = async (req, res) => {
  try {
    const { id } = req.params;
    const administrator = await AssessmentAdministrator.findById(id);

    if (!administrator) {
      return res.status(404).json({ error: 'Administrator not found' });
    }

    // Get statistics
    const statistics = await AssessmentAdministrator.getStatistics(id);
    administrator.statistics = statistics;

    res.json(administrator);
  } catch (error) {
    console.error('Error fetching administrator:', error);
    res.status(500).json({ error: 'Failed to fetch administrator' });
  }
};

/**
 * Update administrator and configs
 */
const updateAdministrator = async (req, res) => {
  try {
    const { id } = req.params;
    const { adminData, configData } = req.body;

    const administrator = await AssessmentAdministrator.update(id, adminData, configData);
    if (!administrator) {
      return res.status(404).json({ error: 'Administrator not found' });
    }

    res.json({
      message: 'Administrator updated successfully',
      administrator
    });
  } catch (error) {
    console.error('Error updating administrator:', error);
    res.status(500).json({ error: 'Failed to update administrator' });
  }
};

/**
 * Update administrator status
 */
const updateAdministratorStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const validStatuses = ['DRAFT', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'COMPLETED', 'ARCHIVED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    await AssessmentAdministrator.updateStatus(id, status);
    res.json({ message: 'Administrator status updated successfully' });
  } catch (error) {
    console.error('Error updating administrator status:', error);
    res.status(500).json({ error: 'Failed to update administrator status' });
  }
};

/**
 * Delete administrator
 */
const deleteAdministrator = async (req, res) => {
  try {
    const { id } = req.params;
    await AssessmentAdministrator.delete(id);
    res.json({ message: 'Administrator deleted successfully' });
  } catch (error) {
    console.error('Error deleting administrator:', error);
    res.status(500).json({ error: 'Failed to delete administrator' });
  }
};

// =====================================================
// USER MAPPING
// =====================================================

/**
 * Invite users to assessment
 */
const inviteUsers = async (req, res) => {
  try {
    const { administrator_id, user_ids, college } = req.body;

    if (!administrator_id || !Array.isArray(user_ids) || user_ids.length === 0 || user_ids.some(id => !/^\d+$/.test(String(id)))) {
      return res.status(400).json({ error: 'Administrator ID and user IDs are required' });
    }

    const institution = req.user.role === 'college_admin' ? req.user.college_name : college;
    if (!institution) return res.status(400).json({ error: 'Institution is required' });
    const result = await AssessmentUserMapping.bulkInvite(administrator_id, user_ids, institution);
    res.status(201).json({
      message: 'Participant registration processed',
      result
    });
  } catch (error) {
    console.error('Error inviting users:', error);
    res.status(500).json({ error: 'Failed to invite users' });
  }
};

/**
 * Get user mappings for an administrator
 */
const getUserMappings = async (req, res) => {
  try {
    const { administrator_id } = req.params;
    const { search, status, page = 1, pageSize = 10 } = req.query;

    const result = await AssessmentUserMapping.getByAdministratorId(administrator_id, {
      search,
      status,
      page: Math.max(1, parseInt(page, 10) || 1),
      pageSize: Math.max(1, Math.min(100, parseInt(pageSize, 10) || 10))
    });

    res.json(result);
  } catch (error) {
    console.error('Error fetching user mappings:', error);
    res.status(500).json({ error: 'Failed to fetch user mappings' });
  }
};

const getEligibleStudents = async (req, res) => {
  const college = req.user.role === 'college_admin' ? req.user.college_name : req.query.college;
  if (typeof college !== 'string' || !college.trim()) return res.status(400).json({ error: 'Institution is required' });
  try {
    const students = await AssessmentUserMapping.eligibleStudents(req.params.administrator_id, {
      college,
      search: typeof req.query.search === 'string' ? req.query.search.trim() : '',
      page: Math.max(1, parseInt(req.query.page, 10) || 1),
      pageSize: Math.max(1, Math.min(100, parseInt(req.query.pageSize, 10) || 25))
    });
    res.json(students);
  } catch (error) {
    console.error('Error fetching eligible students:', error);
    res.status(500).json({ error: 'Failed to fetch eligible students' });
  }
};

/**
 * Download assessment report (multi-sheet Excel)
 */
const downloadAssessmentReport = async (req, res) => {
  const { administrator_id } = req.params;

  try {
    const admin = await AssessmentAdministrator.findById(administrator_id);
    if (!admin) {
      return res.status(404).json({ error: 'Assessment administrator not found' });
    }

    const assessment = await Assessment.findById(admin.assessment_id);

    const [mappingRows] = await pool.execute(
      `SELECT aum.*,
              u.name as user_name,
              u.email as user_email,
              u.department as user_department,
              u.section as user_section,
              ud.mobile_number as user_phone,
              (
                SELECT COUNT(*)
                FROM assessment_user_mappings aum2
                WHERE aum2.assessment_administrator_id = aum.assessment_administrator_id
                  AND aum2.user_id = aum.user_id
              ) as attempts_taken
       FROM assessment_user_mappings aum
       JOIN users u ON aum.user_id = u.id
       LEFT JOIN user_details ud ON ud.user_id = u.id
       WHERE aum.assessment_administrator_id = ?
       ORDER BY u.name ASC`,
      [administrator_id]
    );

    const latestAttempts = new Map();
    for (const row of mappingRows) {
      const previous = latestAttempts.get(row.user_id);
      if (!previous || Number(row.attempt_number) > Number(previous.attempt_number)) {
        latestAttempts.set(row.user_id, row);
      }
    }
    const statusCounts = Array.from(latestAttempts.values()).reduce(
      (acc, row) => {
        acc.total += 1;
        acc[row.status] = (acc[row.status] || 0) + 1;
        return acc;
      },
      { total: 0 }
    );

    const takenCount = ['IN_PROGRESS', 'COMPLETED', 'SUBMITTED', 'DISQUALIFIED']
      .reduce((sum, status) => sum + (statusCounts[status] || 0), 0);

    // Sheet 1: Assessment + Config details
    const sheet1Rows = [];
    const sections = [];

    const addSectionHeader = (title) => {
      const headerRow = sheet1Rows.length;
      sheet1Rows.push([title]);
      return headerRow;
    };

    const assessmentHeaderRow = addSectionHeader('Assessment Details');
    const assessmentStartRow = sheet1Rows.length;
    sheet1Rows.push(
      ['Assessment Title', assessment?.title || admin.assessment_title || ''],
      ['Assessment Unique ID', assessment?.unique_id || admin.assessment_unique_id || ''],
      ['Description', assessment?.description || ''],
      ['Institution', assessment?.institution_name || ''],
      ['Topic', assessment?.topic_name || '']
    );
    sections.push({
      headerRow: assessmentHeaderRow,
      startRow: assessmentStartRow,
      endRow: sheet1Rows.length - 1
    });
    sheet1Rows.push([]);

    const adminHeaderRow = addSectionHeader('Administrator Details');
    const adminStartRow = sheet1Rows.length;
    sheet1Rows.push(
      ['Display Name', admin.display_name || ''],
      ['Administrator Unique ID', admin.unique_id || ''],
      ['Status', admin.status || ''],
      ['Config Name', admin.config_name || ''],
      ['Category', admin.category_name || '']
    );
    sections.push({
      headerRow: adminHeaderRow,
      startRow: adminStartRow,
      endRow: sheet1Rows.length - 1
    });
    sheet1Rows.push([]);

    appendConfigSection(sheet1Rows, 'Timing Configuration', admin.timing_config, sections);
    appendConfigSection(sheet1Rows, 'Proctoring Configuration', admin.proctoring_config, sections);
    appendConfigSection(sheet1Rows, 'Scoring Configuration', admin.scoring_config, sections);
    appendConfigSection(sheet1Rows, 'Question Configuration', admin.question_config, sections);
    appendConfigSection(sheet1Rows, 'Access Configuration', admin.access_config, sections);

    const statusHeaderRow = addSectionHeader('User Status Summary');
    const statusStartRow = sheet1Rows.length;
    const notStartedCount = ['NOT_STARTED', 'INVITED', 'PENDING'].reduce((sum, status) => sum + (statusCounts[status] || 0), 0);
    sheet1Rows.push(
      ['Total Users', statusCounts.total || 0],
      ['Users Taken Assessment', takenCount],
      ['Users Not Started', notStartedCount || 0],
      ['Users In Progress', statusCounts.IN_PROGRESS || 0],
      ['Users Completed', (statusCounts.COMPLETED || 0) + (statusCounts.SUBMITTED || 0)],
      ['Users Disqualified', statusCounts.DISQUALIFIED || 0]
    );
    sections.push({
      headerRow: statusHeaderRow,
      startRow: statusStartRow,
      endRow: sheet1Rows.length - 1
    });

    const workbook = new ExcelJS.Workbook();
    const sheet1 = workbook.addWorksheet('Assessment Summary');
    sheet1.columns = [{ width: 35 }, { width: 60 }];

    sheet1Rows.forEach(row => sheet1.addRow(row));

    const headerStyle = {
      font: { bold: true },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } },
      alignment: { horizontal: 'center', vertical: 'middle' }
    };
    const detailStyle = {
      alignment: { horizontal: 'center', vertical: 'middle' },
      border: {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } }
      }
    };

    sections.forEach(section => {
      const headerRowNumber = section.headerRow + 1;
      sheet1.mergeCells(`A${headerRowNumber}:B${headerRowNumber}`);
      const headerRow = sheet1.getRow(headerRowNumber);
      headerRow.getCell(1).style = headerStyle;
      headerRow.getCell(2).style = headerStyle;

      for (let rowIndex = section.startRow + 1; rowIndex <= section.endRow + 1; rowIndex += 1) {
        const row = sheet1.getRow(rowIndex);
        row.getCell(1).style = detailStyle;
        row.getCell(2).style = detailStyle;
      }
    });

    // Sheet 2: User details with segment/question columns.
    // For random-fetch segments each candidate is assigned a different (and usually
    // smaller) subset of the pool, so question columns are sized to the number of
    // questions a candidate actually answers — not the whole pool. Columns are
    // therefore positional (Q1, Q2, ...) and driven by user_question_assignments,
    // falling back to the segment's fixed question list for legacy data.
    const segments = await AssessmentSegment.getByAssessmentId(admin.assessment_id);
    const mappingIds = mappingRows.map(row => row.id);

    for (const row of mappingRows) {
      if (['IN_PROGRESS', 'COMPLETED', 'SUBMITTED'].includes(row.status)) {
        await AssessmentUserMapping.syncAssignmentWeightages(row.id);
        const score = await computeMappingTotalScore(row.id);
        row.percentage_score = score.percentageScore;
        row.total_score = score.totalScore;
        row.max_possible_score = score.maxPossibleScore;
      }
    }

    // Fallback question list per segment (used when a segment has no per-candidate
    // assignments recorded, e.g. legacy attempts or non-random/fixed segments).
    const poolListBySegment = {};
    for (const segment of segments) {
      const segmentWithQuestions = await AssessmentSegment.getWithQuestions(segment.id);
      poolListBySegment[segment.id] = [
        ...(segmentWithQuestions?.programming_questions || []).map(q => ({
          type: 'PROGRAMMING', qid: q.programming_question_id, name: q.name || 'Programming Question', weight: Number(q.weightage) || 1
        })),
        ...(segmentWithQuestions?.mcq_questions || []).map(q => ({
          type: 'MCQ', qid: q.mcq_question_id, name: q.name || 'MCQ Question', weight: Number(q.weightage) || 1
        }))
      ];
    }

    // Per-candidate assigned questions (ordered) + the number of question columns
    // each segment needs (the max questions answered by any candidate in it).
    const assignmentMap = {};               // `${mappingId}:${segmentId}` -> [{ type, qid }]
    const segmentsWithAssignments = new Set();
    const segmentSlotCount = {};            // segmentId -> question column count
    if (mappingIds.length > 0) {
      const [assignRows] = await pool.execute(
        `SELECT assessment_user_mapping_id, assessment_segment_id, question_type, question_id, weightage, sequence_order
         FROM user_question_assignments
         WHERE assessment_user_mapping_id IN (${mappingIds.map(() => '?').join(',')})
         ORDER BY assessment_segment_id, assessment_user_mapping_id, sequence_order, id`,
        mappingIds
      );
      assignRows.forEach(r => {
        const key = `${r.assessment_user_mapping_id}:${r.assessment_segment_id}`;
        (assignmentMap[key] = assignmentMap[key] || []).push({
          type: r.question_type,
          qid: r.question_id,
          weight: Number(r.weightage) || 1
        });
        segmentsWithAssignments.add(r.assessment_segment_id);
      });
      Object.entries(assignmentMap).forEach(([key, list]) => {
        const segId = Number(key.split(':')[1]);
        segmentSlotCount[segId] = Math.max(segmentSlotCount[segId] || 0, list.length);
      });
    }
    // Segments without per-candidate assignments fall back to the full pool size.
    segments.forEach(segment => {
      if (!segmentsWithAssignments.has(segment.id)) {
        segmentSlotCount[segment.id] = (poolListBySegment[segment.id] || []).length;
      }
    });

    // Ordered question list to render for a given candidate + segment.
    const getAssignedList = (mappingId, segmentId) =>
      assignmentMap[`${mappingId}:${segmentId}`] || poolListBySegment[segmentId] || [];

    const baseHeaders = [
      'Name',
      'Email',
      'Phone',
      'Department',
      'Section',
      'Status',
      'Score (%)',
      'Time Remaining',
      'Overall Time Taken (mm:ss:ms)',
      'Attempt Start Time',
      'Attempt End Time',
      'Refresh Violation Count',
      'Attempt Number',
      'Attempts Taken',
      'Segments Attempted'
    ];

    const headerRow1 = [...baseHeaders];
    const headerRow2 = baseHeaders.map(() => '');
    const merges = [];
    let currentCol = baseHeaders.length;

    baseHeaders.forEach((_, index) => {
      merges.push({ s: { r: 0, c: index }, e: { r: 1, c: index } });
    });

    segments.forEach(segment => {
      const segmentStartCol = currentCol;
      const slotCount = segmentSlotCount[segment.id] || 0;
      // Segment-level columns: existing time remaining + new time taken.
      headerRow1.push(segment.name);
      headerRow2.push('Segment Time Remaining');
      currentCol += 1;
      headerRow1.push(segment.name);
      headerRow2.push('Segment Time Taken (mm:ss:ms)');
      currentCol += 1;
      // Positional question columns (sized to how many questions a candidate answers).
      // Each slot has 4 columns (time taken, question statement, answer given, score).
      for (let slot = 1; slot <= slotCount; slot += 1) {
        const qNo = `Q${slot}`;
        const subLabels = [
          `${qNo} Time Taken (mm:ss:ms)`,
          `${qNo} Question Statement`,
          `${qNo} Answer Given`,
          `${qNo} Score`
        ];
        subLabels.forEach(label => {
          headerRow1.push(segment.name);
          headerRow2.push(label);
          currentCol += 1;
        });
      }
      // Merge the segment name across its whole block (always >= 2 segment columns).
      merges.push({
        s: { r: 0, c: segmentStartCol },
        e: { r: 0, c: currentCol - 1 }
      });
    });

    headerRow1.push('Total Score');
    headerRow2.push('');
    merges.push({ s: { r: 0, c: currentCol }, e: { r: 1, c: currentCol } });

    const segmentAttemptMap = {};
    const segmentTimeRemainingMap = {};
    const segmentTimeTakenMsMap = {};   // `${mappingId}:${segmentId}` -> ms actively spent on its questions
    const overallTimeTakenMsMap = {};   // mappingId -> total ms across all questions
    const mcqSubmissionMap = {};
    const programmingSubmissionMap = {};
    const optionTextMap = {};           // optionId -> option text (for "answer given")
    const optionOwnerMcq = {};          // optionId -> owning mcq_multiselect_questions.id
    const optionsByMcq = {};            // mcq.id -> Set(optionId) for that question
    const mcqMeta = {};                 // mcq.id -> { name, mcqId, baseId }
    const progMeta = {};                // programming_questions.id -> { name }
    // Candidate's MCQ answer attributed to the question it actually belongs to.
    // Answers are matched by the owning question of the selected option (globally
    // unique), so a row mis-stored under the wrong question id is still recovered.
    const mcqAnswerByOwner = {};        // `${mappingId}:${ownerMcqId}` -> { score, selected, time_ms }

    // Every MCQ / programming question id that can appear in a candidate's columns.
    const assignedMcqIds = new Set();
    const assignedProgIds = new Set();
    const collectQids = (list) => (list || []).forEach(a => {
      if (a.type === 'MCQ') assignedMcqIds.add(a.qid);
      else if (a.type === 'PROGRAMMING') assignedProgIds.add(a.qid);
    });
    Object.values(assignmentMap).forEach(collectQids);
    Object.values(poolListBySegment).forEach(collectQids);

    const addTimeTaken = (mappingId, segmentId, ms) => {
      const value = Number(ms) || 0;
      if (value <= 0) return;
      overallTimeTakenMsMap[mappingId] = (overallTimeTakenMsMap[mappingId] || 0) + value;
      if (segmentId !== null && segmentId !== undefined) {
        const key = `${mappingId}:${segmentId}`;
        segmentTimeTakenMsMap[key] = (segmentTimeTakenMsMap[key] || 0) + value;
      }
    };

    if (mappingIds.length > 0) {
      const [segmentCounts] = await pool.execute(
        `SELECT assessment_user_mapping_id, COUNT(DISTINCT assessment_segment_id) as segments_attempted
         FROM assessment_segment_progress
         WHERE assessment_user_mapping_id IN (${mappingIds.map(() => '?').join(',')})
           AND status != 'NOT_STARTED'
         GROUP BY assessment_user_mapping_id`,
        mappingIds
      );
      segmentCounts.forEach(row => {
        segmentAttemptMap[row.assessment_user_mapping_id] = row.segments_attempted;
      });

      const [segmentTimes] = await pool.execute(
        `SELECT assessment_user_mapping_id, assessment_segment_id, time_remaining
         FROM assessment_segment_progress
         WHERE assessment_user_mapping_id IN (${mappingIds.map(() => '?').join(',')})`,
        mappingIds
      );
      segmentTimes.forEach(row => {
        const key = `${row.assessment_user_mapping_id}:${row.assessment_segment_id}`;
        segmentTimeRemainingMap[key] = row.time_remaining ?? '';
      });

      const [timingColumns] = await pool.execute(
        "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('mcq_submissions', 'programming_submissions') AND COLUMN_NAME = 'time_taken_ms'"
      );
      const timingField = table => timingColumns.some(column => column.TABLE_NAME === table)
        ? 'time_taken_ms' : 'NULL AS time_taken_ms';
      const [mcqRows] = await pool.execute(
        `SELECT assessment_user_mapping_id, assessment_segment_id, mcq_question_id,
                best_score, ${timingField('mcq_submissions')}, last_selected_options
         FROM mcq_submissions
         WHERE assessment_user_mapping_id IN (${mappingIds.map(() => '?').join(',')})`,
        mappingIds
      );
      mcqRows.forEach(row => {
        const key = `${row.assessment_user_mapping_id}:${row.mcq_question_id}`;
        let selected = row.last_selected_options;
        if (typeof selected === 'string') {
          try { selected = JSON.parse(selected); } catch (e) { selected = []; }
        }
        const next = {
          score: row.best_score,
          time_ms: row.time_taken_ms ?? 0,
          selected: Array.isArray(selected) ? selected : []
        };
        const prev = mcqSubmissionMap[key];
        if (!prev || (Number(next.score) || 0) >= (Number(prev.score) || 0)) {
          mcqSubmissionMap[key] = next;
        }
        addTimeTaken(row.assessment_user_mapping_id, row.assessment_segment_id, row.time_taken_ms);
      });

      const [progRows] = await pool.execute(
        `SELECT assessment_user_mapping_id, assessment_segment_id, programming_question_id,
                best_score, max_score, best_test_cases_passed, test_cases_total, ${timingField('programming_submissions')},
                last_submitted_code, best_submitted_code
         FROM programming_submissions
         WHERE assessment_user_mapping_id IN (${mappingIds.map(() => '?').join(',')})`,
        mappingIds
      );
      progRows.forEach(row => {
        const key = `${row.assessment_user_mapping_id}:${row.programming_question_id}`;
        const next = {
          score: row.best_score,
          max_score: row.max_score,
          passed: row.best_test_cases_passed ?? 0,
          total: row.test_cases_total ?? 0,
          time_ms: row.time_taken_ms ?? 0,
          code: row.best_submitted_code || row.last_submitted_code || ''
        };
        const prev = programmingSubmissionMap[key];
        if (!prev || (Number(next.score) || 0) >= (Number(prev.score) || 0)) {
          programmingSubmissionMap[key] = next;
        }
        addTimeTaken(row.assessment_user_mapping_id, row.assessment_segment_id, row.time_taken_ms);
      });

      // Resolve MCQ statements. Assigned ids are always mcq_multiselect_questions.id,
      // so key strictly by mcq.id (keying by base id too caused collisions where one
      // question's base id equals another question's mcq id -> wrong statement/answer).
      if (assignedMcqIds.size > 0) {
        const ids = Array.from(assignedMcqIds);
        const placeholders = ids.map(() => '?').join(',');
        const [metaRows] = await pool.execute(
          `SELECT mq.id AS mcq_id, mq.question_id AS base_id, q.name
           FROM mcq_multiselect_questions mq
           JOIN questions q ON mq.question_id = q.id
           WHERE mq.id IN (${placeholders})`,
          ids
        );
        const mcqIds = new Set();
        metaRows.forEach(r => {
          mcqMeta[r.mcq_id] = { name: r.name, mcqId: r.mcq_id, baseId: r.base_id };
          mcqIds.add(r.mcq_id);
        });
        if (mcqIds.size > 0) {
          const optIds = Array.from(mcqIds);
          const [optionRows] = await pool.execute(
            `SELECT id, text, mcq_multiselect_question_id FROM options
             WHERE mcq_multiselect_question_id IN (${optIds.map(() => '?').join(',')})`,
            optIds
          );
          optionRows.forEach(o => {
            optionTextMap[o.id] = o.text;
            optionOwnerMcq[o.id] = o.mcq_multiselect_question_id;
            (optionsByMcq[o.mcq_multiselect_question_id] = optionsByMcq[o.mcq_multiselect_question_id] || new Set()).add(o.id);
          });
        }
      }

      // Resolve programming question statements.
      if (assignedProgIds.size > 0) {
        const ids = Array.from(assignedProgIds);
        const [metaRows] = await pool.execute(
          `SELECT pq.id AS pid, q.name
           FROM programming_questions pq
           JOIN questions q ON pq.question_id = q.id
           WHERE pq.id IN (${ids.map(() => '?').join(',')})`,
          ids
        );
        metaRows.forEach(r => { progMeta[r.pid] = { name: r.name }; });
      }

      // Attribute each MCQ answer to its real question via the owning question of the
      // selected option(s). This recovers answers that were stored under a different
      // question id and prevents an answer from being shown against the wrong question.
      Object.entries(mcqSubmissionMap).forEach(([key, sub]) => {
        const mappingId = key.split(':')[0];
        let owner = null;
        for (const oid of (sub.selected || [])) {
          if (optionOwnerMcq[oid] !== undefined) { owner = optionOwnerMcq[oid]; break; }
        }
        if (owner === null) return; // no identifiable selection (blank / attempted only)
        const ownerKey = `${mappingId}:${owner}`;
        const prev = mcqAnswerByOwner[ownerKey];
        if (!prev || (Number(sub.score) || 0) >= (Number(prev.score) || 0)) {
          mcqAnswerByOwner[ownerKey] = sub;
        }
      });
    }

    const sheet2Rows = [headerRow1, headerRow2];
    mappingRows.forEach(row => {
      const dataRow = [
        row.user_name || '',
        row.user_email || '',
        row.user_phone || 'NA',
        row.user_department || 'NA',
        row.user_section || 'NA',
        row.status || '',
        row.percentage_score !== null && row.percentage_score !== undefined
          ? Number(row.percentage_score)
          : '',
        formatDurationMinutes(row.time_remaining),
        formatDurationMs(overallTimeTakenMsMap[row.id]),
        formatDateTime(row.assessment_started_time),
        formatDateTime(row.assessment_ended_time || row.submitted_at),
        row.refresh_violation_count ?? 'NA',
        row.attempt_number ?? 'NA',
        row.attempts_taken || row.attempt_number || 1,
        segmentAttemptMap[row.id] || 0
      ];

      // Accumulate the overall score from the questions actually assigned to this
      // candidate so the totals always match the per-question scores shown (and never
      // exceed the max from stale/duplicate submission rows).
      let rowObtained = 0;
      let rowMax = 0;

      segments.forEach(segment => {
        const segmentKey = `${row.id}:${segment.id}`;
        dataRow.push(formatDurationMinutes(segmentTimeRemainingMap[segmentKey]));
        dataRow.push(formatDurationMs(segmentTimeTakenMsMap[segmentKey]));

        const slotCount = segmentSlotCount[segment.id] || 0;
        const assigned = getAssignedList(row.id, segment.id);
        for (let slot = 0; slot < slotCount; slot += 1) {
          const a = assigned[slot];
          // Candidate has no question in this positional slot (assigned fewer) -> blank.
          if (!a) { dataRow.push('', '', '', ''); continue; }

          rowMax += Number(a.weight) || 1;

          if (a.type === 'PROGRAMMING') {
            const submission = programmingSubmissionMap[`${row.id}:${a.qid}`];
            const progScore = submission && submission.score !== null && submission.score !== undefined
              ? resolveProgrammingObtainedScore(submission.score, a.weight, submission.max_score)
              : null;
            if (progScore !== null) rowObtained += progScore;
            // Time taken
            dataRow.push(submission ? formatDurationMs(submission.time_ms) : '');
            // Question statement
            dataRow.push(progMeta[a.qid]?.name || a.name || '');
            // Answer given (the submitted code)
            dataRow.push(submission?.code || '');
            // Score (with passed/total when available)
            if (submission && submission.total > 0) {
              const scoreValue = progScore !== null ? progScore.toFixed(2) : '0.00';
              dataRow.push(`${scoreValue} (${submission.passed}/${submission.total})`);
            } else if (progScore !== null) {
              dataRow.push(progScore.toFixed(2));
            } else {
              dataRow.push('');
            }
          } else {
            // MCQ: attribute the answer to this question via the owning question of the
            // selected option (robust to answers stored under a different question id).
            // Fall back to id-keyed lookup (covers attempted-but-blank rows).
            const meta = mcqMeta[a.qid] || {};
            const submission = mcqAnswerByOwner[`${row.id}:${a.qid}`]
              || mcqSubmissionMap[`${row.id}:${meta.baseId}`]
              || mcqSubmissionMap[`${row.id}:${a.qid}`];
            const optSet = optionsByMcq[a.qid];
            // Only show selected options that actually belong to this question.
            const validSelected = (submission?.selected || [])
              .filter(id => !optSet || optSet.has(Number(id)));
            const mcqScore = submission && submission.score !== null && submission.score !== undefined
              ? Number(submission.score) : null;
            if (mcqScore !== null) rowObtained += mcqScore;
            // Time taken
            dataRow.push(submission ? formatDurationMs(submission.time_ms) : '');
            // Question statement
            dataRow.push(meta.name || a.name || '');
            // Answer given (selected option text(s))
            dataRow.push(validSelected.length > 0
              ? validSelected.map(id => stripHtml(optionTextMap[id]) ?? id).join(', ')
              : '');
            // Score
            dataRow.push(mcqScore !== null ? mcqScore.toFixed(2) : '');
          }
        }
      });

      // Overwrite Score (%) and Total Score with values derived from the assigned
      // questions above so the report is internally consistent.
      const rowTotal = Math.max(0, rowObtained);
      dataRow[6] = rowMax > 0 ? parseFloat((rowTotal / rowMax * 100).toFixed(2)) : 0;
      dataRow.push(parseFloat(rowTotal.toFixed(2)));
      sheet2Rows.push(dataRow);
    });

    const sheet2 = workbook.addWorksheet('User Details');
    sheet2Rows.forEach(row => sheet2.addRow(row));

    merges.forEach(merge => {
      sheet2.mergeCells(
        merge.s.r + 1,
        merge.s.c + 1,
        merge.e.r + 1,
        merge.e.c + 1
      );
    });

    const sheet2HeaderStyle = {
      font: { bold: true },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } },
      alignment: { horizontal: 'center', vertical: 'middle' },
      border: {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } }
      }
    };
    const sheet2CellStyle = {
      alignment: { horizontal: 'left', vertical: 'middle' },
      border: {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } }
      }
    };
    const statusStyles = {
      DISQUALIFIED: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } } },
      COMPLETED: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF00FF00' } } },
      SUBMITTED: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD4EDDA' } } },
      IN_PROGRESS: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } } }
    };

    sheet2.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.style = rowNumber <= 2 ? sheet2HeaderStyle : sheet2CellStyle;
      });
    });

    const statusColIndex = baseHeaders.indexOf('Status') + 1;
    if (statusColIndex > 0) {
      sheet2.eachRow({ includeEmpty: true }, (row, rowNumber) => {
        if (rowNumber <= 2) return;
        const cell = row.getCell(statusColIndex);
        const statusStyle = statusStyles[cell.value];
        if (statusStyle) {
          cell.style = { ...sheet2CellStyle, ...statusStyle };
        }
      });
    }

    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=assessment-report-${administrator_id}.xlsx`);
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('Error generating assessment report:', error);
    res.status(500).json({ error: 'Failed to generate assessment report' });
  }
};

/**
 * Allow user to reattempt assessment
 */
const allowReattempt = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Mapping not found' });
    }

    // Only allow reattempt for IN_PROGRESS, COMPLETED, SUBMITTED, or DISQUALIFIED
    if (!['IN_PROGRESS', 'COMPLETED', 'SUBMITTED', 'DISQUALIFIED'].includes(mapping.status)) {
      return res.status(400).json({ error: `Cannot allow reattempt for status: ${mapping.status}` });
    }

    const result = await AssessmentUserMapping.createReattempt(mapping_id);

    res.json({
      message: 'Reattempt allowed successfully',
      mapping_id: result.id,
      attempt_number: result.attempt_number
    });
  } catch (error) {
    console.error('Error allowing reattempt:', error);
    res.status(500).json({ error: error.message || 'Failed to allow reattempt' });
  }
};

/**
 * User-initiated retake. Creates a fresh attempt for the logged-in user as long as a
 * previous attempt is finished and the configured max attempts has not been reached.
 */
const retakeAssessment = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // The mapping must belong to the requesting user.
    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Only finished attempts can be retaken.
    if (!['COMPLETED', 'SUBMITTED', 'DISQUALIFIED'].includes(mapping.status)) {
      return res.status(400).json({ error: `Cannot retake an assessment with status: ${mapping.status}` });
    }

    // Enforce the configured attempt limit (attempts already used vs allowed).
    const accessConfig = await AccessConfig.findByAdminId(mapping.assessment_administrator_id);
    const maxAttempts = accessConfig?.max_attempts || 1;
    const [usedRows] = await pool.execute(
      `SELECT COUNT(*) AS used FROM assessment_user_mappings
       WHERE user_id = ? AND assessment_administrator_id = ?`,
      [mapping.user_id, mapping.assessment_administrator_id]
    );
    const attemptsUsed = usedRows[0]?.used || 0;
    if (attemptsUsed >= maxAttempts) {
      return res.status(400).json({ error: 'You have reached the maximum number of attempts for this assessment' });
    }

    // Don't allow a retake after the assessment window has closed.
    const timingConfig = await TimingConfig.findByAdminId(mapping.assessment_administrator_id);
    if (timingConfig?.end_date_time && isAssessmentExpired(timingConfig.end_date_time)) {
      return res.status(400).json({ error: 'This assessment has expired' });
    }

    const result = await AssessmentUserMapping.createReattempt(mapping_id);

    res.json({
      message: 'New attempt created',
      mapping_id: result.id,
      attempt_number: result.attempt_number
    });
  } catch (error) {
    console.error('Error creating retake:', error);
    res.status(500).json({ error: error.message || 'Failed to start retake' });
  }
};

/**
 * Allow reattempt for all eligible users in a configuration
 */
const allowReattemptForAll = async (req, res) => {
  try {
    const { administrator_id } = req.params;

    const admin = await AssessmentAdministrator.findById(administrator_id);
    if (!admin) {
      return res.status(404).json({ error: 'Configuration not found' });
    }

    const result = await AssessmentUserMapping.bulkCreateReattempts(administrator_id);

    res.json({
      message: `Created ${result.created} new attempt(s). ${result.skipped} user(s) skipped.`,
      ...result
    });
  } catch (error) {
    console.error('Error allowing reattempt for all:', error);
    res.status(500).json({ error: error.message || 'Failed to refresh attempts for all users' });
  }
};

/**
 * Extend remaining time for an in-progress user mapping (admin)
 */
const extendTime = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const minutes = Number(req.body.minutes);

    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) {
      return res.status(400).json({ error: 'Minutes must be between 1 and 180' });
    }

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Mapping not found' });
    }

    if (mapping.status !== 'IN_PROGRESS') {
      return res.status(400).json({
        error: `Can only extend time for in-progress attempts. Current status: ${mapping.status}`
      });
    }

    const admin = await AssessmentAdministrator.findById(mapping.assessment_administrator_id);
    const timingMode = admin?.timing_config?.timing_mode;
    if (!['OVERALL', 'SEGMENT_WISE', 'BOTH'].includes(timingMode)) {
      return res.status(409).json({ error: 'Assessment timing configuration is unavailable' });
    }
    const extraSeconds = Math.round(minutes * 60);

    const updated = await AssessmentUserMapping.extendTime(mapping_id, extraSeconds, timingMode);

    const scopeLabel = timingMode === 'SEGMENT_WISE'
      ? 'segment'
      : timingMode === 'BOTH'
        ? 'overall and segment'
        : 'overall';

    res.json({
      message: `Added ${minutes} minute(s) to ${scopeLabel} timer`,
      mapping_id: updated.id,
      timing_mode: timingMode,
      extended_minutes: minutes,
      time_remaining: updated.time_remaining,
      segment_time_remaining: updated.segment_time_remaining
    });
  } catch (error) {
    console.error('Error extending time:', error);
    res.status(500).json({ error: error.message || 'Failed to extend time' });
  }
};

/**
 * Refresh violation count for disqualified user
 */
const refreshViolation = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Mapping not found' });
    }

    // Only allow refresh for DISQUALIFIED status
    if (mapping.status !== 'DISQUALIFIED') {
      return res.status(400).json({ error: `Can only refresh violation for DISQUALIFIED users. Current status: ${mapping.status}` });
    }

    const result = await AssessmentUserMapping.refreshViolation(mapping_id);

    res.json({
      message: 'Violation refreshed successfully. User can continue the assessment.',
      mapping_id: result.id,
      refresh_violation_count: result.refresh_violation_count,
      status: result.status
    });
  } catch (error) {
    console.error('Error refreshing violation:', error);
    res.status(500).json({ error: error.message || 'Failed to refresh violation' });
  }
};

/**
 * Delete user mapping
 */
const deleteUserMapping = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    await AssessmentUserMapping.delete(mapping_id);
    res.json({ message: 'User mapping deleted successfully' });
  } catch (error) {
    console.error('Error deleting user mapping:', error);
    res.status(500).json({ error: 'Failed to delete user mapping' });
  }
};

/**
 * Send invitation to user
 */
const sendInvitation = async (req, res) => {
  try {
    const result = await assessmentInvitation.send(req.params.mapping_id, req.user.id);
    if (result.status === 'unavailable') return res.status(503).json({ error: 'Email invitations are unavailable' });
    if (result.status === 'ineligible') return res.status(409).json({ error: 'Only the latest pending attempt can receive an invitation' });
    res.json(result);
  } catch (error) {
    console.error('Error sending invitation:', error);
    res.status(500).json({ error: 'Failed to send invitation' });
  }
};

const getInvitationSummary = async (req, res) => {
  try {
    res.json(await assessmentInvitation.summary(req.params.administrator_id));
  } catch (error) {
    res.status(503).json({ available: false, error: 'Email invitations are unavailable' });
  }
};

const sendAllInvitations = async (req, res) => {
  try {
    const result = await assessmentInvitation.sendAll(req.params.administrator_id, req.user.id, req.body?.retry_failed === true);
    if (!result.available) return res.status(503).json({ error: 'Email invitations are unavailable' });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: 'Failed to process invitations' });
  }
};

/**
 * Get user's assessments
 */
const getMyAssessments = async (req, res) => {
  try {
    const { status, page = 1, pageSize = 10 } = req.query;

    const result = await AssessmentUserMapping.getByUserId(req.user.id, {
      status,
      page: parseInt(page),
      pageSize: parseInt(pageSize)
    });

    res.json(result);
  } catch (error) {
    console.error('Error fetching user assessments:', error);
    res.status(500).json({ error: 'Failed to fetch assessments' });
  }
};

/**
 * Get assessment start info (before starting)
 */
const getStartInfo = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    // Get mapping
    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // Verify user
    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Get administrator with all configs
    const admin = await AssessmentAdministrator.findById(mapping.assessment_administrator_id);
    if (!admin) {
      return res.status(404).json({ error: 'Administrator not found' });
    }

    // Get segments
    const segments = await AssessmentSegment.getByAssessmentId(admin.assessment_id);

    // Calculate total questions
    let totalQuestions = 0;
    const segmentQuestionCounts = {};
    if (admin.question_config?.fetch_random_question) {
      for (const segment of segments) {
        const criteria = await RandomFetchCriteria.findBySegmentId(segment.id);
        const segmentTotal = (criteria || []).reduce((sum, c) => sum + (c.total_questions || 0), 0);
        segmentQuestionCounts[segment.id] = segmentTotal;
        totalQuestions += segmentTotal;
      }
    } else {
      segments.forEach(segment => {
        const progCount = segment.programming_question_count || 0;
        const mcqCount = segment.mcq_question_count || 0;
        const segmentTotal = progCount + mcqCount;
        segmentQuestionCounts[segment.id] = segmentTotal;
        totalQuestions += segmentTotal;
      });
    }

    // Build response
    const response = {
      display_name: admin.display_name,
      assessment_title: admin.assessment_title,
      total_duration: admin.timing_config?.total_time || 0,
      timing_mode: admin.timing_config?.timing_mode || 'OVERALL',
      start_date_time: admin.timing_config?.start_date_time || null,
      end_date_time: admin.timing_config?.end_date_time || null,
      segment_count: segments.length,
      total_questions: totalQuestions,
      threshold_for_pass: admin.scoring_config?.threshold_for_pass || 40,
      threshold_type: admin.scoring_config?.threshold_type || 'PERCENTAGE',
      instruction_page: admin.instruction_page,
      requires_access_code: !!admin.access_config?.access_code,
      proctoring_enabled: admin.proctoring_config?.proctoring_enabled || false,
      full_screen_mandatory: admin.proctoring_config?.full_screen_mandatory || false,
      webcam_required: admin.proctoring_config?.webcam_required || false,
      max_tab_switch_allowed: admin.proctoring_config?.max_tab_switch_allowed ?? -1,
      disable_copy_paste: !!admin.proctoring_config?.disable_copy_paste,
      auto_submit_on_timeout: admin.timing_config?.auto_submit_on_timeout || false,
      allow_back_navigation: admin.timing_config?.allow_early_segment_submit !== false, // Default true
      negative_marking_enabled: admin.scoring_config?.negative_marking_enabled || false,
      negative_mark_percentage: admin.scoring_config?.negative_mark_percentage || 0,
      fetch_random_question: admin.question_config?.fetch_random_question || false,
      randomize_question_to_users: admin.question_config?.randomize_question_to_users || false,
      allow_resume: admin.access_config?.allow_resume !== false, // Default true
      resume_window_minutes: admin.access_config?.resume_window_minutes || 30,
      max_attempts: admin.access_config?.max_attempts || 1,
      ip_restriction: admin.access_config?.ip_restriction || null,
      is_not_started_yet: isAssessmentNotStartedYet(admin.timing_config?.start_date_time),
      is_expired: isAssessmentExpired(admin.timing_config?.end_date_time),
      segments: segments.map(segment => ({
        id: segment.id,
        name: segment.name,
        segment_duration: segment.segment_duration,
        question_count: segmentQuestionCounts[segment.id] || 0
      }))
    };

    res.json(response);
  } catch (error) {
    console.error('Error fetching start info:', error);
    res.status(500).json({ error: 'Failed to fetch assessment details' });
  }
};

/**
 * Start assessment
 */
const startAssessment = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { access_code } = req.body;

    // Get mapping
    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // Verify user
    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Check access code if required
    const accessConfig = await AccessConfig.findByAdminId(mapping.assessment_administrator_id);
    if (accessConfig?.access_code && accessConfig.access_code !== access_code) {
      return res.status(400).json({ error: 'Invalid access code' });
    }

    // Enforce IP restriction if configured
    const clientIp = req.ip || req.connection?.remoteAddress;
    if (!isIpAllowed(clientIp, accessConfig?.ip_restriction)) {
      return res.status(403).json({ error: 'Access from your network is not allowed for this assessment' });
    }

    const result = await AssessmentUserMapping.startAssessment(mapping_id, {
      ip_address: req.ip || req.connection.remoteAddress,
      browser_info: req.headers['user-agent']
    });

    res.json({
      message: 'Assessment started successfully',
      attempt_id: result.id,
      mapping: result
    });
  } catch (error) {
    console.error('Error starting assessment:', error);
    const message = error.message || 'Failed to start assessment';
    const clientErrors = [
      'Assessment has not started yet',
      'Assessment has expired',
      'Assessment already in progress',
      'Assessment already completed',
      'Cannot start assessment from'
    ];
    const status = clientErrors.some((text) => message.includes(text)) ? 400 : 500;
    res.status(status).json({ error: message });
  }
};

/**
 * Get assessment data for taking (in progress assessment)
 */
const getAssessmentTake = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    // Get mapping
    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // Verify user
    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Check if assessment is in progress or can be started
    if (!['IN_PROGRESS', 'INVITED', 'NOT_STARTED', 'PAUSED'].includes(mapping.status)) {
      return res.status(400).json({ error: `Assessment cannot be taken. Current status: ${mapping.status}` });
    }

    // If not in progress, start it first
    if (mapping.status !== 'IN_PROGRESS') {
      try {
        // Enforce IP restriction on auto-start as well
        const accessConfigForIp = await AccessConfig.findByAdminId(mapping.assessment_administrator_id);
        const clientIp = req.ip || req.connection?.remoteAddress;
        if (!isIpAllowed(clientIp, accessConfigForIp?.ip_restriction)) {
          return res.status(403).json({ error: 'Access from your network is not allowed for this assessment' });
        }
        await AssessmentUserMapping.startAssessment(mapping_id, {
          ip_address: req.ip || req.connection.remoteAddress,
          browser_info: req.headers['user-agent']
        });
        // Re-fetch mapping to get updated status
        const updatedMapping = await AssessmentUserMapping.findById(mapping_id);
        Object.assign(mapping, updatedMapping);
      } catch (error) {
        console.error('Error starting assessment:', error);
        return res.status(400).json({ error: error.message || 'Failed to start assessment' });
      }
    }

    // Get administrator with all configs
    const admin = await AssessmentAdministrator.findById(mapping.assessment_administrator_id);
    if (!admin) {
      return res.status(404).json({ error: 'Administrator not found' });
    }

    // Get question config (already loaded on admin)
    const config = admin.question_config || {};

    // Get segments
    const segments = await AssessmentSegment.getByAssessmentId(admin.assessment_id);
    
    if (!segments || segments.length === 0) {
      return res.status(400).json({ error: 'No segments found for this assessment' });
    }
    
    // Get current segment progress
    let currentSegmentIndex = mapping.current_segment_index || 0;
    let currentSegment = segments[currentSegmentIndex];
    
    // If segment index is out of bounds, default to first segment
    if (!currentSegment) {
      currentSegment = segments[0];
      currentSegmentIndex = 0;
      // Update mapping to point to first segment
      await pool.execute(
        'UPDATE assessment_user_mappings SET current_segment_index = 0 WHERE id = ?',
        [mapping_id]
      );
    }
    
    if (!currentSegment) {
      // If segment index is out of bounds, default to first segment
      const firstSegment = segments[0];
      if (firstSegment) {
        // Update mapping to point to first segment
        await pool.execute(
          'UPDATE assessment_user_mappings SET current_segment_index = 0 WHERE id = ?',
          [mapping_id]
        );
        // Use first segment
        const segmentToUse = firstSegment;
        const segmentIndexToUse = 0;
        
        // Continue with first segment logic below
        // (We'll set currentSegment and currentSegmentIndex)
        currentSegment = segmentToUse;
        currentSegmentIndex = segmentIndexToUse;
      } else {
        return res.status(404).json({ error: 'No segments available' });
      }
    }

    // Get questions assigned to this user for current segment
    let [questionAssignments] = await pool.execute(
      `SELECT uqa.*
       FROM user_question_assignments uqa
       WHERE uqa.assessment_user_mapping_id = ? AND uqa.assessment_segment_id = ?
       ORDER BY uqa.sequence_order ASC`,
      [mapping_id, currentSegment.id]
    );

    // If no questions assigned, try to assign them (should have been done on start, but handle edge case)
    if (!questionAssignments || questionAssignments.length === 0) {
      try {
        // Check if questions exist for this specific segment
        const [segmentAssignments] = await pool.execute(
          'SELECT COUNT(*) as count FROM user_question_assignments WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?',
          [mapping_id, currentSegment.id]
        );
        
        // Check if questions exist for other segments
        const [allAssignments] = await pool.execute(
          'SELECT COUNT(*) as count FROM user_question_assignments WHERE assessment_user_mapping_id = ?',
          [mapping_id]
        );
        
        // If no questions assigned for this segment, try to assign
        // This handles cases where assignment failed partially or questions weren't assigned for this segment
        if (segmentAssignments[0].count === 0) {
          console.log(`No questions found for segment ${currentSegment.id} (${currentSegment.name}), attempting to assign...`);
          
          // First check if segment has questions configured
          const [segmentProgQuestions] = await pool.execute(
            'SELECT COUNT(*) as count FROM segment_programming_questions WHERE assessment_segment_id = ?',
            [currentSegment.id]
          );
          const [segmentMCQQuestions] = await pool.execute(
            'SELECT COUNT(*) as count FROM segment_mcq_questions WHERE assessment_segment_id = ?',
            [currentSegment.id]
          );
          
          const totalSegmentQuestions = (segmentProgQuestions[0]?.count || 0) + (segmentMCQQuestions[0]?.count || 0);
          
          console.log(`Segment ${currentSegment.id} (${currentSegment.name}): Found ${segmentProgQuestions[0]?.count || 0} programming and ${segmentMCQQuestions[0]?.count || 0} MCQ questions in database`);
          
          if (totalSegmentQuestions === 0 && !config.fetch_random_question) {
            console.error(`Segment ${currentSegment.id} (${currentSegment.name}) has no questions configured and random fetch is disabled`);
            return res.status(400).json({ 
              error: `Segment "${currentSegment.name}" has no questions configured. Please add questions to this segment.` 
            });
          }
          
          // If questions exist but weren't assigned, try to assign them
          if (totalSegmentQuestions > 0) {
            console.log(`Segment ${currentSegment.id} has ${totalSegmentQuestions} questions, attempting assignment...`);
          }
          
          await AssessmentUserMapping.assignQuestionsToUser(mapping_id);
        }
        
        // Re-fetch assignments after potential assignment
        const [retryAssignments] = await pool.execute(
          `SELECT uqa.*
           FROM user_question_assignments uqa
           WHERE uqa.assessment_user_mapping_id = ? AND uqa.assessment_segment_id = ?
           ORDER BY uqa.sequence_order ASC`,
          [mapping_id, currentSegment.id]
        );
        
        if (retryAssignments && retryAssignments.length > 0) {
          // Replace the array with new assignments
          questionAssignments = retryAssignments;
        } else {
          console.error(`No questions available for segment ${currentSegment.id} after assignment attempt`);
          return res.status(400).json({ 
            error: `No questions available for segment "${currentSegment.name}". Please contact administrator.` 
          });
        }
      } catch (error) {
        console.error('Error assigning questions:', error);
        // If it's a duplicate entry error, just continue - questions might already be assigned
        if (error.code === 'ER_DUP_ENTRY') {
          console.log('Duplicate entry error, re-fetching assignments...');
          // Re-fetch assignments one more time
          const [retryAssignments] = await pool.execute(
            `SELECT uqa.*
             FROM user_question_assignments uqa
             WHERE uqa.assessment_user_mapping_id = ? AND uqa.assessment_segment_id = ?
             ORDER BY uqa.sequence_order ASC`,
            [mapping_id, currentSegment.id]
          );
          if (retryAssignments && retryAssignments.length > 0) {
            questionAssignments = retryAssignments;
          } else {
            console.error(`No questions found after duplicate entry error for segment ${currentSegment.id}`);
            return res.status(400).json({ 
              error: `No questions available for segment "${currentSegment.name}". Please contact administrator.` 
            });
          }
        } else {
          console.error('Failed to assign questions:', error.message);
          return res.status(400).json({ 
            error: `Failed to assign questions: ${error.message || 'Please contact administrator.'}` 
          });
        }
      }
    }

    // Get full question details for each assigned question (batched)
    const questions = await loadQuestionsForSegmentTake({
      segmentId: currentSegment.id,
      mappingId: mapping_id,
      questionAssignments,
      shuffleOptionsInMcq: !!config.shuffle_options_in_mcq,
      seededShuffleFn: seededShuffle
    });

    // Calculate time remaining (use IST wall-clock start + persisted timer for active attempts)
    const totalDuration = admin.timing_config?.total_time || 0;
    const elapsedSeconds = mapping.assessment_started_time
      ? elapsedSecondsSinceWallClock(mapping.assessment_started_time)
      : 0;
    const persistedTimeRemaining = Number(mapping.time_remaining);
    let timeRemaining = totalDuration > 0
      ? Math.max(0, totalDuration - elapsedSeconds)
      : totalDuration;

    if (
      mapping.status === 'IN_PROGRESS' &&
      Number.isFinite(persistedTimeRemaining) &&
      persistedTimeRemaining > 0
    ) {
      timeRemaining = persistedTimeRemaining;
    }

    // Server-side backstop for auto-submit on timeout.
    const autoSubmitOnTimeout = admin.timing_config?.auto_submit_on_timeout !== false; // default true
    const gracePeriodSeconds = admin.timing_config?.grace_period_seconds || 0;
    const timedOutByElapsed = totalDuration > 0 && elapsedSeconds > (totalDuration + gracePeriodSeconds);
    const hasActivePersistedTime = (
      mapping.status === 'IN_PROGRESS' &&
      Number.isFinite(persistedTimeRemaining) &&
      persistedTimeRemaining > 0
    );

    if (autoSubmitOnTimeout && timedOutByElapsed && !hasActivePersistedTime) {
      try {
        await autoGradeSavedDraftsForMapping(mapping_id, { userId: mapping.user_id });
        const submitResult = await AssessmentUserMapping.submitAssessment(mapping_id);
        return res.json({
          auto_submitted: true,
          message: 'Time has expired; the assessment was automatically submitted.',
          result: submitResult
        });
      } catch (e) {
        console.error('Auto-submit on timeout failed:', e);
      }
    }

    // Calculate segment time remaining if segment-wise timing
    let segmentTimeRemaining = 0;
    if (admin.timing_config?.timing_mode === 'SEGMENT_WISE' && currentSegment.segment_duration) {
      const persistedSegmentTime = Number(mapping.segment_time_remaining);
      if (
        mapping.status === 'IN_PROGRESS' &&
        Number.isFinite(persistedSegmentTime) &&
        persistedSegmentTime > 0
      ) {
        segmentTimeRemaining = persistedSegmentTime;
      } else {
      // Get segment start time from progress
      const [progressRows] = await pool.execute(
        'SELECT * FROM assessment_segment_progress WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?',
        [mapping_id, currentSegment.id]
      );
      if (progressRows[0]?.started_at) {
        const segmentElapsed = elapsedSecondsSinceWallClock(progressRows[0].started_at);
        segmentTimeRemaining = Math.max(0, currentSegment.segment_duration - segmentElapsed);
      } else {
        segmentTimeRemaining = currentSegment.segment_duration;
      }
      }
    }

    // Get saved answers from database
    let answersMap = {};
    try {
      answersMap = await UserQuestionAssignment.getSavedAnswers(mapping_id, currentSegment.id);
    } catch (e) {
      console.log('No saved answers found or table not exists');
    }

    const hasSavedTime = mapping.time_remaining > 0;
    const hasSavedSegmentTime = mapping.segment_time_remaining > 0;

    // Prefer saved remaining time when available (never exceed computed time)
    const actualTimeRemaining = hasSavedTime
      ? Math.min(mapping.time_remaining, timeRemaining || mapping.time_remaining)
      : timeRemaining;

    const actualSegmentTimeRemaining = hasSavedSegmentTime
      ? Math.min(mapping.segment_time_remaining, segmentTimeRemaining || mapping.segment_time_remaining)
      : segmentTimeRemaining;

    // Check if this is a resume
    const isResume =
      (hasSavedTime && mapping.time_remaining < totalDuration) ||
      (hasSavedSegmentTime && currentSegment?.segment_duration && mapping.segment_time_remaining < currentSegment.segment_duration);

    // If resuming, increment resume count
    if (isResume) {
      await AssessmentUserMapping.resume(mapping_id);
    }

    // Prefer segment progress for the active question index (mapping column can be stale)
    const segmentProgressRow = await AssessmentSegmentProgress.findByMappingAndSegment(
      mapping_id,
      currentSegment.id
    );
    const resolvedQuestionIndex = segmentProgressRow?.current_question_index ?? mapping.current_question_index ?? 0;

    res.json({
      questions: questions.map(q => ({
        ...q,
        question_type: q.question_type || (q.programming_question_id ? 'PROGRAMMING' : 'MCQ')
      })),
      display_name: admin.display_name,
      assessment_title: mapping.assessment_title,
      time_remaining: actualTimeRemaining,
      segment_time_remaining: actualSegmentTimeRemaining,
      total_time_worked: mapping.total_time_worked || 0,
      resume_count: (mapping.resume_count || 0) + (isResume ? 1 : 0),
      current_segment: {
        id: currentSegment.id,
        name: currentSegment.name,
        segment_duration: currentSegment.segment_duration,
        time_remaining: actualSegmentTimeRemaining
      },
      current_segment_index: currentSegmentIndex,
      current_question_index: resolvedQuestionIndex,
      saved_answers: answersMap,
      allow_segment_switch: isConfigFlagEnabled(admin.proctoring_config?.allow_segment_switch, true),
      proctoring: {
        proctoring_enabled: admin.proctoring_config?.proctoring_enabled || false,
        full_screen_mandatory: admin.proctoring_config?.full_screen_mandatory || false,
        webcam_required: admin.proctoring_config?.webcam_required || false,
        max_tab_switch_allowed: admin.proctoring_config?.max_tab_switch_allowed ?? -1,
        disable_copy_paste: !!admin.proctoring_config?.disable_copy_paste,
        disable_right_click: !!admin.proctoring_config?.disable_right_click
      },
      segments: segments.map(s => ({
        id: s.id,
        name: s.name,
        segment_duration: s.segment_duration
      })),
      total_duration: totalDuration,
      timing_mode: admin.timing_config?.timing_mode || 'OVERALL',
      tab_switch_count: mapping.tab_switch_count || 0
    });
  } catch (error) {
    console.error('Error fetching assessment take data:', error);
    res.status(500).json({
      error: 'Failed to fetch assessment data',
      details: error.message
    });
  }
};

/**
 * Get assessment questions for user
 */
const getAssessmentQuestions = async (req, res) => {
  try {
    const { mapping_id, segment_id } = req.params;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // Verify user
    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const questions = await UserQuestionAssignment.getByMappingAndSegment(mapping_id, segment_id);
    const progress = await AssessmentSegmentProgress.findByMappingAndSegment(mapping_id, segment_id);

    res.json({
      questions,
      progress
    });
  } catch (error) {
    console.error('Error fetching assessment questions:', error);
    res.status(500).json({ error: 'Failed to fetch questions' });
  }
};

/**
 * Submit assessment
 */
const submitAssessment = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // Verify user
    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!['IN_PROGRESS', 'SUBMITTED', 'COMPLETED'].includes(mapping.status)) {
      return res.status(409).json({ error: 'This attempt cannot be submitted' });
    }
    let autoGraded = { graded: [], errors: [], skipped: 0 };
    try {
      if (mapping.status === 'IN_PROGRESS') autoGraded = await autoGradeSavedDraftsForMapping(mapping_id, {
        userId: mapping.user_id
      });
    } catch (gradeError) {
      console.error('Auto-grade on submit failed, continuing with existing scores:', gradeError);
    }

    const result = await AssessmentUserMapping.submitAssessment(mapping_id);

    const config = await ScoringConfig.findByAdminId(mapping.assessment_administrator_id);
    const showScore = result.status !== 'DISQUALIFIED' && require('../utils/resultRelease').isReleased(
      config?.show_score_at_end, config?.show_score_scheduled_time
    );
    res.json({
      message: 'Assessment submitted successfully',
      show_score: showScore,
      score: showScore ? Number(result.percentage_score) : undefined,
      result: { id: result.id, status: result.status },
      auto_graded: { graded_count: autoGraded.graded.length, error_count: autoGraded.errors.length }
    });
  } catch (error) {
    console.error('Error submitting assessment:', error);
    res.status(500).json({ error: error.message || 'Failed to submit assessment' });
  }
};

/**
 * Update assessment progress
 */
const updateProgress = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { current_segment_index, total_time_worked } = req.body;

    await AssessmentUserMapping.updateActivity(mapping_id, {
      current_segment_index,
      total_time_worked
    });

    res.json({ message: 'Progress updated' });
  } catch (error) {
    console.error('Error updating progress:', error);
    res.status(500).json({ error: 'Failed to update progress' });
  }
};

/**
 * Log proctoring event
 */
const logProctoringEvent = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { event_type, metadata, details, segment_id } = req.body;

    // Support both 'metadata' and 'details' field names
    const eventMetadata = metadata || details || {};

    await ProctoringLog.log({
      assessment_user_mapping_id: mapping_id,
      event_type,
      metadata: eventMetadata,
      segment_id
    });

    // Handle tab switch events
    if (event_type === 'TAB_SWITCH' || event_type === 'WINDOW_BLUR') {
      const result = await AssessmentUserMapping.incrementTabSwitch(mapping_id);
      return res.json(result);
    }

    res.json({ message: 'Event logged' });
  } catch (error) {
    console.error('Error logging proctoring event:', error);
    res.status(500).json({ error: 'Failed to log event' });
  }
};

/**
 * Submit feedback
 */
const submitFeedback = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { rating, comment } = req.body;
    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) return res.status(404).json({ error: 'Assessment not found' });
    if (Number(mapping.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'Access denied' });
    if (!['COMPLETED', 'SUBMITTED'].includes(mapping.status)) return res.status(400).json({ error: 'Complete the assessment before submitting feedback' });
    if (!Number.isInteger(Number(rating)) || Number(rating) < 1 || Number(rating) > 5) return res.status(400).json({ error: 'Rating must be between 1 and 5' });

    const config = await ScoringConfig.findByAdminId(mapping.assessment_administrator_id);
    if (!config?.show_feedback_or_rating) return res.status(403).json({ error: 'Feedback is disabled' });
    if (mapping.feedback_rating != null) return res.status(409).json({ error: 'Feedback already submitted' });
    const saved = await AssessmentUserMapping.submitFeedback(mapping_id, { rating, comment });
    if (!saved) return res.status(409).json({ error: 'Feedback already submitted' });
    res.json({ message: 'Feedback submitted successfully' });
  } catch (error) {
    console.error('Error submitting feedback:', error);
    res.status(500).json({ error: 'Failed to submit feedback' });
  }
};

/**
 * Get assessment result
 */
const getAssessmentResult = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    // Verify user or admin (primary_admin, college_admin, or generic admin)
    const isAdmin = ['primary_admin', 'campuszen_admin', 'college_admin', 'admin'].includes(req.user.role);
    
    if (mapping.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Get scoring config to check if results should be shown
    const scoringConfig = await ScoringConfig.findByAdminId(mapping.assessment_administrator_id);
    const { isReleased } = require('../utils/resultRelease');
    if (!isAdmin && (!['COMPLETED', 'SUBMITTED', 'DISQUALIFIED'].includes(mapping.status) || !isReleased(scoringConfig?.show_score_at_end, scoringConfig?.show_score_scheduled_time))) {
      return res.status(403).json({ error: 'Results are not available' });
    }

    const segmentProgress = await AssessmentSegmentProgress.getByMappingId(mapping_id);
    const proctoringLogs = await ProctoringLog.getByMappingId(mapping_id);

    // Get proctoring config for max_tab_switch_allowed
    const proctoringConfig = await ProctoringConfig.findByAdminId(mapping.assessment_administrator_id);
    const maxTabSwitchAllowed = proctoringConfig?.max_tab_switch_allowed ?? -1;

    // Get segment names for proctoring logs
    const admin = await AssessmentAdministrator.findById(mapping.assessment_administrator_id);
    const segments = await AssessmentSegment.getByAssessmentId(admin?.assessment_id);
    const segmentMap = {};
    segments.forEach(s => { segmentMap[s.id] = s.name; });

    // Enhance proctoring logs with segment names
    const enhancedProctoringLogs = proctoringLogs.map(log => ({
      ...log,
      segment_name: log.segment_id ? segmentMap[log.segment_id] || 'Unknown' : null,
      violation_cycle: log.metadata?.violation_cycle || mapping.refresh_violation_count || 1
    }));

    // Calculate total violations:
    // total = current_count + maxAllowed * (refresh_violation_count - 1)
    const currentViolationCount = mapping.tab_switch_count || 0;
    const refreshViolationCount = mapping.refresh_violation_count || 1;
    const totalViolations = maxTabSwitchAllowed >= 0 
      ? currentViolationCount + (maxTabSwitchAllowed * (refreshViolationCount - 1))
      : currentViolationCount;

    // Attribute each MCQ answer to the question it actually belongs to using the owning
    // question of the selected option (option ids are globally unique). This recovers
    // answers that were stored under a different question id and keeps the per-question
    // scores/answers consistent with the downloadable report.
    const [allMcqSubs] = await pool.execute(
      'SELECT mcq_question_id, best_score, last_selected_options FROM mcq_submissions WHERE assessment_user_mapping_id = ?',
      [mapping_id]
    );
    const allOptionIds = new Set();
    const parsedMcqSubs = allMcqSubs.map(s => {
      let sel = s.last_selected_options;
      if (typeof sel === 'string') { try { sel = JSON.parse(sel); } catch (e) { sel = []; } }
      sel = Array.isArray(sel) ? sel.map(Number).filter(n => !isNaN(n)) : [];
      sel.forEach(id => allOptionIds.add(id));
      return { ...s, sel };
    });
    const ownerByOpt = {};
    const optTextById = {};
    if (allOptionIds.size > 0) {
      const ids = Array.from(allOptionIds);
      const [orows] = await pool.execute(
        `SELECT id, text, mcq_multiselect_question_id FROM options WHERE id IN (${ids.map(() => '?').join(',')})`,
        ids
      );
      orows.forEach(o => { ownerByOpt[o.id] = o.mcq_multiselect_question_id; optTextById[o.id] = o.text; });
    }
    const mcqByOwner = {}; // owning mcq.id -> { best_score, sel }
    parsedMcqSubs.forEach(s => {
      let owner = null;
      for (const oid of s.sel) { if (ownerByOpt[oid] !== undefined) { owner = ownerByOpt[oid]; break; } }
      if (owner === null) return;
      const prev = mcqByOwner[owner];
      if (!prev || (Number(s.best_score) || 0) >= (Number(prev.best_score) || 0)) mcqByOwner[owner] = s;
    });

    // Enhance segment progress with detailed question data
    const detailedSegmentProgress = await Promise.all(segmentProgress.map(async (segment) => {
      // Get questions assigned to this user for this segment
      const questions = await UserQuestionAssignment.getByMappingAndSegment(mapping_id, segment.assessment_segment_id);
      
      // Get submissions for these questions
      const enhancedQuestions = await Promise.all(questions.map(async (q) => {
        if (q.question_type === 'PROGRAMMING') {
          const submission = await ProgrammingSubmission.findByAssessmentAndQuestion(mapping_id, q.question_id);
          const rawScore = submission?.best_score || 0;
          const resolvedScore = resolveProgrammingObtainedScore(
            rawScore,
            q.weightage,
            submission?.max_score
          );
          return {
            ...q,
            is_attempted: !!submission,
            submitted_code: submission?.best_submitted_code,
            language_used: submission?.language_used,
            test_cases_passed: submission?.best_test_cases_passed,
            test_cases_total: submission?.test_cases_total,
            user_answer: null,
            score: resolvedScore
          };
        }

        // MCQ: prefer the answer attributed by option ownership; fall back to an
        // id-keyed lookup (covers attempted-but-unanswered rows).
        const owned = mcqByOwner[q.question_id];
        let selIds = owned ? owned.sel : [];
        let score = owned ? owned.best_score : null;
        let attempted = !!owned;
        if (!owned) {
          const resolvedQuestionId = await MCQSubmission.resolveQuestionId(q.question_id);
          const [subRows] = await pool.execute(
            `SELECT * FROM mcq_submissions
             WHERE assessment_user_mapping_id = ? AND mcq_question_id IN (?, ?)
             ORDER BY best_score DESC, last_answered_at DESC, id DESC
             LIMIT 1`,
            [mapping_id, resolvedQuestionId, q.question_id]
          );
          const sub = subRows[0] || null;
          if (sub) {
            attempted = true;
            score = sub.best_score;
            let sel = sub.last_selected_options;
            if (typeof sel === 'string') { try { sel = JSON.parse(sel); } catch (e) { sel = []; } }
            selIds = Array.isArray(sel) ? sel.map(Number).filter(n => !isNaN(n)) : [];
          }
        }

        return {
          ...q,
          is_attempted: attempted,
          user_answer: selIds.length ? selIds.map(id => stripHtml(optTextById[id]) ?? id).join(', ') : null,
          score: Number(score) || 0
        };
      }));

      // Derive the segment totals from the questions actually assigned to this
      // candidate so the per-question scores always add up to the segment score
      // (stale/duplicate submission rows from other question sets are ignored).
      const segObtained = enhancedQuestions.reduce((sum, q) => sum + (Number(q.score) || 0), 0);
      const segMax = enhancedQuestions.reduce((sum, q) => sum + (Number(q.weightage) || 1), 0);
      const segAttempted = enhancedQuestions.filter(q => q.is_attempted).length;

      return {
        ...segment,
        score: segObtained,
        max_score: segMax,
        attempted_questions: segAttempted,
        total_questions: enhancedQuestions.length,
        questions: enhancedQuestions
      };
    }));

    // Keep the overall score consistent with the (assigned) per-segment scores above.
    const derivedTotalScore = detailedSegmentProgress.reduce((sum, seg) => sum + (Number(seg.score) || 0), 0);
    const derivedMaxScore = detailedSegmentProgress.reduce((sum, seg) => sum + (Number(seg.max_score) || 0), 0);
    const derivedPercentage = derivedMaxScore > 0 ? (derivedTotalScore / derivedMaxScore * 100) : 0;

    if (!isAdmin) {
      const questions = detailedSegmentProgress.flatMap(segment => segment.questions || []);
      const threshold = Number(scoringConfig?.threshold_for_pass ?? 40);
      const showAnswers = isReleased(scoringConfig?.show_correct_answers_after, scoringConfig?.show_answers_scheduled_time);
      const correctAnswerText = {};
      const mcqIds = showAnswers ? questions.filter(question => question.question_type === 'MCQ').map(question => question.question_id) : [];
      if (mcqIds.length) {
        const [options] = await pool.execute(`SELECT mcq_multiselect_question_id, text FROM options WHERE is_correct = 1 AND mcq_multiselect_question_id IN (${mcqIds.map(() => '?').join(',')}) ORDER BY id`, mcqIds);
        for (const option of options) (correctAnswerText[option.mcq_multiselect_question_id] ||= []).push(stripHtml(option.text));
      }
      const isCorrect = question => Number(question.weightage) > 0 && Number(question.score) >= Number(question.weightage);
      return res.json({
        display_name: mapping.administrator_name,
        assessment_title: mapping.assessment_title,
        score: derivedPercentage,
        status: mapping.status,
        threshold_type: scoringConfig?.threshold_type || 'PERCENTAGE',
        passed: mapping.status !== 'DISQUALIFIED' && (scoringConfig?.threshold_type === 'ABSOLUTE_SCORE' ? derivedTotalScore : derivedPercentage) >= threshold,
        threshold_for_pass: threshold,
        total_questions: questions.length,
        correct_answers: questions.filter(isCorrect).length,
        attempted: questions.filter(question => question.is_attempted).length,
        marks_obtained: derivedTotalScore,
        total_marks: derivedMaxScore,
        time_taken: Number(mapping.total_time_worked) || 0,
        show_feedback: mapping.status !== 'DISQUALIFIED' && Boolean(scoringConfig?.show_feedback_or_rating),
        feedback_submitted: mapping.feedback_rating != null,
        segments: detailedSegmentProgress.map(segment => ({id:segment.assessment_segment_id,name:segment.segment_name || segmentMap[segment.assessment_segment_id],percentage:segment.max_score > 0 ? segment.score / segment.max_score * 100 : 0,correct:segment.questions.filter(isCorrect).length,total:segment.total_questions,marks_obtained:segment.score,total_marks:segment.max_score})),
        show_answers: showAnswers,
        answers: showAnswers ? questions.map(question => ({question_text:question.question_title || question.question_name || question.name,user_answer:question.user_answer,is_correct:isCorrect(question),correct_answer:correctAnswerText[question.question_id]?.join(', ')})) : undefined
      });
    }

    res.json({
      mapping: {
        ...mapping,
        attempts_used: mapping.attempt_number,
        max_attempts: (await AccessConfig.findByAdminId(mapping.assessment_administrator_id))?.max_attempts ?? 1,
        total_score: derivedTotalScore,
        percentage_score: parseFloat(derivedPercentage.toFixed(2)),
        refresh_violation_count: refreshViolationCount,
        total_violations: totalViolations
      },
      segment_progress: detailedSegmentProgress,
      proctoring_logs: enhancedProctoringLogs,
      proctoring_summary: {
        current_tab_switch_count: currentViolationCount,
        refresh_violation_count: refreshViolationCount,
        max_tab_switch_allowed: maxTabSwitchAllowed,
        total_violations: totalViolations
      },
      show_correct_answers: scoringConfig?.show_correct_answers_after || false
    });
  } catch (error) {
    console.error('Error fetching assessment result:', error);
    res.status(500).json({ error: 'Failed to fetch result' });
  }
};

/**
 * Increment resume count when user continues an in-progress assessment
 */
const incrementResumeCount = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }
    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (mapping.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: 'Assessment is not in progress' });
    }

    // Enforce resume policy from access config
    const accessConfig = await AccessConfig.findByAdminId(mapping.assessment_administrator_id);
    if (accessConfig && accessConfig.allow_resume === false) {
      return res.status(403).json({ error: 'Resume is not allowed for this assessment' });
    }
    if (accessConfig?.allow_resume !== false && mapping.last_activity_at) {
      const resumeWindow = accessConfig?.resume_window_minutes || 30;
      const minutesSinceLastActivity = (Date.now() - new Date(mapping.last_activity_at).getTime()) / (1000 * 60);
      if (minutesSinceLastActivity > resumeWindow) {
        await AssessmentUserMapping.updateStatus(mapping_id, 'ABANDONED');
        return res.status(403).json({ error: 'Resume window has expired' });
      }
    }

    await AssessmentUserMapping.resume(mapping_id);
    res.json({ message: 'Resume count updated' });
  } catch (error) {
    console.error('Error incrementing resume count:', error);
    res.status(500).json({ error: 'Failed to update resume count' });
  }
};

/**
 * Save answer (auto-save individual answer)
 * For MCQ, also calculates if answer is correct
 */
const saveAnswer = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { question_id, question_type, answer } = req.body;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (mapping.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: 'Assessment is not in progress' });
    }

    let isCorrect = null;
    let score = null;
    let timeToSolve = null; // configured expected time for this question (seconds), if any
    let questionWeight = 0;

    // For MCQ, calculate if the answer is correct
    if (question_type === 'MCQ' && answer) {
      // Get correct options for this MCQ
      const [correctOptions] = await pool.execute(
        `SELECT id FROM options WHERE mcq_multiselect_question_id = ? AND is_correct = 1`,
        [question_id]
      );
      const correctIds = correctOptions.map(o => o.id).sort((a, b) => a - b);
      
      // Get selected options from answer (could be array or single value)
      let selectedIds = [];
      if (Array.isArray(answer)) {
        selectedIds = answer.map(id => parseInt(id)).filter(id => !isNaN(id)).sort((a, b) => a - b);
      } else if (answer.selected_options) {
        selectedIds = answer.selected_options.map(id => parseInt(id)).filter(id => !isNaN(id)).sort((a, b) => a - b);
      } else if (typeof answer === 'number' || typeof answer === 'string') {
        const parsed = parseInt(answer);
        if (!isNaN(parsed)) selectedIds = [parsed];
      }

      // Check if selected matches correct
      isCorrect = correctIds.length === selectedIds.length && 
                  correctIds.every((id, idx) => id === selectedIds[idx]);

      // Get question marks/weightage
      const [questionInfo] = await pool.execute(
        `SELECT q.points, q.time_to_solve, smq.positive_marks, smq.negative_marks
         FROM mcq_multiselect_questions mq
         JOIN questions q ON mq.question_id = q.id
         LEFT JOIN segment_mcq_questions smq ON smq.mcq_question_id = mq.id
         WHERE mq.id = ?
         LIMIT 1`,
        [question_id]
      );
      
      const marks = questionInfo[0]?.positive_marks || questionInfo[0]?.points || 1;
      const negativeMarks = questionInfo[0]?.negative_marks || 0;
      timeToSolve = questionInfo[0]?.time_to_solve ?? null;

      const [assignRows] = await pool.execute(
        `SELECT weightage FROM user_question_assignments
         WHERE assessment_user_mapping_id = ? AND question_type = 'MCQ' AND question_id = ?
         LIMIT 1`,
        [mapping_id, question_id]
      );
      questionWeight = parseFloat(assignRows[0]?.weightage) || marks;

      // Calculate score using configured question weight
      if (isCorrect) {
        score = questionWeight;
      } else if (selectedIds.length > 0) {
        score = negativeMarks > 0
          ? -(negativeMarks / marks) * questionWeight
          : 0;
      } else {
        score = 0;
      }
    }

    // Get segment_id from segment_index
    const segment_id = await AssessmentSegmentProgress.getSegmentIdByIndex(mapping_id, mapping.current_segment_index);

    // Get correct options for MCQ to pass to submission
    let correctOptions = [];
    if (question_type === 'MCQ') {
      const [mcqRows] = await pool.execute(
        `SELECT id, question_id
         FROM mcq_multiselect_questions
         WHERE id = ? OR question_id = ?
         LIMIT 1`,
        [question_id, question_id]
      );
      const mcqId = mcqRows[0]?.id;

      const [correctOpts] = await pool.execute(
        `SELECT id FROM options WHERE mcq_multiselect_question_id = ? AND is_correct = 1`,
        [mcqId || question_id]
      );
      correctOptions = correctOpts.map(o => o.id);
    }

    // Save or update the answer in mcq_submissions table
    if (question_type === 'MCQ') {
      const [mcqRows] = await pool.execute(
        `SELECT id, question_id
         FROM mcq_multiselect_questions
         WHERE id = ?
         LIMIT 1`,
        [question_id]
      );
      const mcqId = mcqRows[0]?.id || question_id;
      await MCQSubmission.createOrUpdateForAssessment({
        user_id: req.user.id,
        assessment_user_mapping_id: mapping_id,
        assessment_segment_id: segment_id,
        mcq_question_id: mcqId,
        selected_options: Array.isArray(answer) ? answer : (answer?.selected_options || [answer]),
        correct_options: correctOptions,
        is_correct: isCorrect,
        score: score || 0,
        max_score: questionWeight
      });

      // Accumulate millisecond-precision time spent on this question (sent as a
      // delta by the client). Resume-safe because we add to the running total.
      const deltaMs = Number(req.body.time_taken_ms);
      if (Number.isFinite(deltaMs) && deltaMs > 0) {
        try {
          await pool.execute(
            `UPDATE mcq_submissions ms
             LEFT JOIN mcq_multiselect_questions mq
               ON mq.question_id = ms.mcq_question_id OR mq.id = ms.mcq_question_id
             SET ms.time_taken_ms = COALESCE(ms.time_taken_ms, 0) + ?
             WHERE ms.assessment_user_mapping_id = ?
               AND (ms.mcq_question_id = ? OR mq.id = ?)`,
            [Math.round(deltaMs), mapping_id, mcqRows[0]?.question_id || question_id, mcqId]
          );
        } catch (e) {
          // Legacy DB without time_taken_ms column; ignore so answer saving still works.
        }
      }
    } else if (question_type === 'PROGRAMMING') {
      const submittedCode = typeof answer === 'string' ? answer : answer?.code;
      const languageUsed = req.body.language || answer?.language;

      if (typeof submittedCode !== 'string') {
        return res.status(400).json({ error: 'Code must be text' });
      }
      if (!languageUsed) {
        return res.status(400).json({ error: 'Language is required' });
      }

      await ProgrammingSubmission.saveCodeDraftForAssessment({
        user_id: req.user.id,
        assessment_user_mapping_id: mapping_id,
        assessment_segment_id: segment_id,
        programming_question_id: question_id,
        submitted_code: submittedCode,
        language_used: languageUsed
      });
    }

    // Update segment score from all submissions
    let segmentScore = null;
    let mappingScore = null;
    if (segment_id) {
      segmentScore = await AssessmentSegmentProgress.updateSegmentScore(mapping_id, segment_id);
      // Cascade: update mapping total score from all segment scores
      mappingScore = await AssessmentSegmentProgress.updateMappingTotalScore(mapping_id);
    }

    // ANOMALY DETECTION: flag suspiciously fast correct answers in the proctoring log.
    // A candidate reading answers from DevTools / an AI overlay (without ever losing focus,
    // so client-side proctoring never fires) tends to submit correct answers almost
    // instantly. We measure the gap since the previous answer save (a clean per-question
    // timing signal, see last_answer_saved_at) and log a RAPID_ANSWER event when a CORRECT
    // answer arrives faster than a human plausibly could. This never blocks the candidate or
    // leaks anything to the client — it is purely a server-side flag for reviewers.
    //
    // The threshold is derived from each question's configured `time_to_solve` (the expected
    // time budget set by the author) rather than a single flat number: answering correctly in
    // a tiny fraction of the allotted time is the real signal. We only fall back to a flat
    // value for questions that have no time_to_solve configured.
    if (question_type === 'MCQ' && isCorrect === true) {
      const SUSPICIOUS_FRACTION = 0.15;          // <15% of allotted time => suspicious
      const MIN_THRESHOLD_SECONDS = 2;           // floor so tiny budgets don't yield ~0s
      const FALLBACK_THRESHOLD_SECONDS = 3;      // used when time_to_solve isn't configured
      const usingTimeToSolve = Number.isFinite(timeToSolve) && timeToSolve > 0;
      const thresholdSeconds = usingTimeToSolve
        ? Math.max(MIN_THRESHOLD_SECONDS, Math.round(timeToSolve * SUSPICIOUS_FRACTION))
        : FALLBACK_THRESHOLD_SECONDS;
      try {
        const [timeRows] = await pool.execute(
          `SELECT TIMESTAMPDIFF(SECOND, COALESCE(last_answer_saved_at, assessment_started_time), NOW()) AS seconds_spent
           FROM assessment_user_mappings WHERE id = ?`,
          [mapping_id]
        );
        const secondsSpent = timeRows[0]?.seconds_spent;
        if (secondsSpent !== null && secondsSpent !== undefined && secondsSpent <= thresholdSeconds) {
          await ProctoringLog.log({
            assessment_user_mapping_id: mapping_id,
            event_type: 'RAPID_ANSWER',
            segment_id,
            metadata: {
              question_id,
              question_type,
              is_correct: true,
              seconds_spent: secondsSpent,
              threshold_seconds: thresholdSeconds,
              time_to_solve: usingTimeToSolve ? timeToSolve : null,
              basis: usingTimeToSolve ? 'time_to_solve' : 'fallback',
              reason: usingTimeToSolve
                ? `Correct answer submitted in under ${Math.round(SUSPICIOUS_FRACTION * 100)}% of the allotted time`
                : 'Correct answer submitted faster than humanly plausible'
            }
          });
        }
      } catch (anomalyErr) {
        // Anomaly detection must never break answer saving (e.g. legacy table without the
        // last_answer_saved_at column). Log and continue.
        console.error('Rapid-answer anomaly check failed:', anomalyErr);
      }
    }

    // Record when this answer was saved, used to time the NEXT question. Kept separate from
    // last_activity_at so periodic progress pings don't pollute the per-question timing.
    try {
      await pool.execute(
        `UPDATE assessment_user_mappings SET last_answer_saved_at = NOW() WHERE id = ?`,
        [mapping_id]
      );
    } catch (e) { /* legacy table without column; safe to ignore */ }

    // Update mapping last activity
    await AssessmentUserMapping.updateActivity(mapping_id, {});

    // SECURITY: Do NOT return correctness or running score to the candidate during a live attempt.
    // Returning is_correct/score lets a student read the Network tab in DevTools and brute-force
    // answers in real time (no focus change, so client-side proctoring never fires). Scores are
    // still computed and persisted server-side above; results are revealed only after submission
    // (and only if the assessment is configured to show them).
    res.json({ message: 'Answer saved' });
  } catch (error) {
    console.error('Error saving answer:', error);
    res.status(500).json({ error: 'Failed to save answer' });
  }
};

/**
 * Save progress (periodic auto-save of timer and position)
 */
const saveProgress = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { 
      current_segment_index, 
      current_question_index, 
      time_remaining, 
      segment_time_remaining,
      total_time_worked,
      segment_id,
      time_spent
    } = req.body;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (mapping.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: 'Assessment is not in progress' });
    }

    // Update mapping with progress data
    await AssessmentUserMapping.saveProgress(mapping_id, {
      current_segment_index,
      current_question_index,
      time_remaining,
      segment_time_remaining,
      total_time_worked,
      segment_id,
      time_spent
    });

    // Update segment progress if segment_id is provided or we can determine it
    let actualSegmentId = segment_id;
    if (!actualSegmentId && current_segment_index !== undefined) {
      const admin = await AssessmentAdministrator.findById(mapping.assessment_administrator_id);
      if (admin) {
        const segments = await AssessmentSegment.getByAssessmentId(admin.assessment_id);
        if (segments && segments[current_segment_index]) {
          actualSegmentId = segments[current_segment_index].id;
        }
      }
    }

    if (actualSegmentId) {
      await AssessmentSegmentProgress.updateProgressByMappingAndSegment(mapping_id, actualSegmentId, {
        time_remaining: segment_time_remaining,
        time_used: time_spent,
        current_question_index: current_question_index,
        status: 'IN_PROGRESS'
      });

      
      if (actualSegmentId && current_question_index !== undefined) {
        // We need to know which question it is. 
        // In assessments, questions are assigned.
        const [assignments] = await pool.execute(
          `SELECT question_id, question_type FROM user_question_assignments 
           WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ? 
           ORDER BY sequence_order ASC`,
          [mapping_id, actualSegmentId]
        );

        if (assignments && assignments[current_question_index]) {
          const { question_id, question_type } = assignments[current_question_index];
          if (question_type === 'PROGRAMMING') {
            await ProgrammingSubmission.markAttemptedForAssessment({
              user_id: req.user.id,
              assessment_user_mapping_id: mapping_id,
              assessment_segment_id: actualSegmentId,
              programming_question_id: question_id
            });
          } else if (question_type === 'MCQ') {
            await MCQSubmission.markAttemptedForAssessment({
              user_id: req.user.id,
              assessment_user_mapping_id: mapping_id,
              assessment_segment_id: actualSegmentId,
              mcq_question_id: question_id
            });
          }
        }
      }

      // Derive attempted_questions from submission records (do NOT increment on submit)
      // attempted_questions = (#MCQ submissions + #Programming submissions) for this mapping+segment
      const [mcqCountRows] = await pool.execute(
        `SELECT COUNT(*) as cnt
         FROM mcq_submissions
         WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?`,
        [mapping_id, actualSegmentId]
      );
      const [progCountRows] = await pool.execute(
        `SELECT COUNT(*) as cnt
         FROM programming_submissions
         WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?`,
        [mapping_id, actualSegmentId]
      );

      const attemptedQuestions =
        (parseInt(mcqCountRows?.[0]?.cnt, 10) || 0) +
        (parseInt(progCountRows?.[0]?.cnt, 10) || 0);

      await AssessmentSegmentProgress.updateProgressByMappingAndSegment(mapping_id, actualSegmentId, {
        attempted_questions: attemptedQuestions
      });
    }

    res.json({ message: 'Progress saved' });
  } catch (error) {
    console.error('Error saving progress:', error);
    res.status(500).json({ error: 'Failed to save progress' });
  }
};

/**
 * Regrade saved-but-unsubmitted programming code for all users in a configuration.
 */
const regradeSavedCodeForAdministrator = async (req, res) => {
  try {
    const { administrator_id } = req.params;

    const admin = await AssessmentAdministrator.findById(administrator_id);
    if (!admin) {
      return res.status(404).json({ error: 'Configuration not found' });
    }

    const summary = await regradeSavedDraftsForAdministrator(administrator_id);

    res.json({
      message: `Graded ${summary.drafts_graded} saved code submission(s) across ${summary.mappings_processed} user(s).`,
      ...summary
    });
  } catch (error) {
    console.error('Error regrading saved code:', error);
    res.status(500).json({ error: error.message || 'Failed to regrade saved code' });
  }
};

/**
 * Submit code (programming question submission)
 * Runs all test cases including hidden ones and calculates score
 */
const submitCode = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { question_id, code, language } = req.body;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (mapping.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: 'Assessment is not in progress' });
    }

    const segment_id = await AssessmentSegmentProgress.getSegmentIdByIndex(
      mapping_id,
      mapping.current_segment_index
    );

    const evaluation = await gradeProgrammingSubmissionForAssessment({
      mappingId: mapping_id,
      userId: req.user.id,
      programmingQuestionId: question_id,
      code,
      language,
      segmentId: segment_id
    });

    const deltaMs = Number(req.body.time_taken_ms);
    if (Number.isFinite(deltaMs) && deltaMs > 0) {
      try {
        await pool.execute(
          `UPDATE programming_submissions
           SET time_taken_ms = COALESCE(time_taken_ms, 0) + ?
           WHERE assessment_user_mapping_id = ? AND programming_question_id = ?`,
          [Math.round(deltaMs), mapping_id, question_id]
        );
      } catch (e) {
        // Legacy DB without time_taken_ms column; ignore.
      }
    }

    const mappingScore = await AssessmentSegmentProgress.updateMappingTotalScore(mapping_id);
    await AssessmentUserMapping.updateActivity(mapping_id, {});

    res.json({
      message: 'Code submitted successfully',
      test_cases_passed: evaluation.testCasesPassed,
      test_cases_total: evaluation.totalTestCases,
      score: evaluation.percentageScore,
      earned_points: evaluation.absoluteScore,
      total_points: evaluation.questionWeight,
      total_score: mappingScore?.totalScore,
      percentage_score: mappingScore?.percentageScore,
      results: evaluation.testResults.filter((r) => !r.is_hidden).map((r) => ({
        passed: r.passed,
        input: r.input,
        expected_result: r.expected_result,
        actual_output: r.actual_output
      })),
      hidden_passed: evaluation.hiddenPassed,
      hidden_total: evaluation.hiddenTotal
    });
  } catch (error) {
    console.error('Error submitting code:', error);
    res.status(500).json({ error: 'Failed to submit code' });
  }
};

/**
 * Move to next segment
 */
const nextSegment = async (req, res) => {
  try {
    const { mapping_id } = req.params;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (mapping.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: 'Assessment is not in progress' });
    }

    // Get admin and segments
    const admin = await AssessmentAdministrator.findById(mapping.assessment_administrator_id);
    const segments = await AssessmentSegment.getByAssessmentId(admin.assessment_id);

    const currentIndex = Number(mapping.current_segment_index) || 0;

    // Mark the segment being submitted as completed
    if (currentIndex < segments.length) {
      await AssessmentSegmentProgress.markSegmentCompleted(mapping_id, currentIndex);
    }

    // Advance to the next segment that is not yet completed (first unanswered segment)
    let nextIndex = -1;
    for (let i = currentIndex + 1; i < segments.length; i++) {
      const seg = segments[i];
      const progress = await AssessmentSegmentProgress.findByMappingAndSegment(mapping_id, seg.id);
      if (!progress || progress.status !== 'COMPLETED') {
        nextIndex = i;
        break;
      }
    }

    if (nextIndex === -1) {
      return res.status(400).json({ error: 'No more segments' });
    }

    // Update current segment index
    await AssessmentUserMapping.updateSegmentIndex(mapping_id, nextIndex);

    // Get questions for next segment
    const nextSegmentData = segments[nextIndex];
    const questions = await getSegmentQuestions(nextSegmentData.id, mapping_id);

    // Start the next segment if the candidate has not opened it yet
    let progress = await AssessmentSegmentProgress.findByMappingAndSegment(mapping_id, nextSegmentData.id);
    const wasNotStarted = !progress || progress.status === 'NOT_STARTED';

    if (wasNotStarted) {
      await AssessmentSegmentProgress.startSegment(
        mapping_id,
        nextSegmentData.id,
        nextSegmentData.segment_duration
      );
      progress = await AssessmentSegmentProgress.findByMappingAndSegment(mapping_id, nextSegmentData.id);
    }

    // Fresh segments default time_remaining to 0 in DB — use full segment duration unless
    // the candidate is resuming with saved time or elapsed time can be calculated.
    let segmentTimeRemaining;
    if (wasNotStarted) {
      segmentTimeRemaining = nextSegmentData.segment_duration || 0;
    } else if ((progress?.time_remaining ?? 0) > 0) {
      segmentTimeRemaining = progress.time_remaining;
    } else if (progress?.started_at) {
      const segmentElapsed = Math.floor(
        (Date.now() - new Date(progress.started_at).getTime()) / 1000
      );
      segmentTimeRemaining = Math.max(0, (nextSegmentData.segment_duration || 0) - segmentElapsed);
    } else {
      segmentTimeRemaining = nextSegmentData.segment_duration || 0;
    }

    await AssessmentUserMapping.saveProgress(mapping_id, {
      current_segment_index: nextIndex,
      current_question_index: 0,
      segment_time_remaining: segmentTimeRemaining,
    });

    const savedAnswers = await UserQuestionAssignment.getSavedAnswers(mapping_id, nextSegmentData.id);

    res.json({
      segment_index: nextIndex,
      segment: nextSegmentData,
      questions,
      segment_duration: nextSegmentData.segment_duration,
      segment_time_remaining: segmentTimeRemaining,
      saved_answers: savedAnswers
    });
  } catch (error) {
    console.error('Error moving to next segment:', error);
    res.status(500).json({ error: 'Failed to move to next segment' });
  }
};

/**
 * Switch to a different segment
 */
const switchSegment = async (req, res) => {
  try {
    const { mapping_id } = req.params;
    const { segment_index } = req.body;

    const mapping = await AssessmentUserMapping.findById(mapping_id);
    if (!mapping) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    if (mapping.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (mapping.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: 'Assessment is not in progress' });
    }

    // Get admin and check if segment switch is allowed
    const admin = await AssessmentAdministrator.findById(mapping.assessment_administrator_id);
    const segments = await AssessmentSegment.getByAssessmentId(admin.assessment_id);
    
    if (segment_index < 0 || segment_index >= segments.length) {
      return res.status(400).json({ error: 'Invalid segment index' });
    }

    // Enforce inter-segment navigation policy. When disabled, candidates cannot jump
    // between segments (segments lock once completed; forward progress uses "next segment").
    const proctoringConfig = await ProctoringConfig.findByAdminId(mapping.assessment_administrator_id);
    const allowSegmentSwitch = isConfigFlagEnabled(proctoringConfig?.allow_segment_switch, true);
    if (!allowSegmentSwitch && Number(segment_index) !== Number(mapping.current_segment_index)) {
      return res.status(403).json({ error: 'Segment navigation is disabled for this assessment' });
    }

    // Update current segment index
    await AssessmentUserMapping.updateSegmentIndex(mapping_id, segment_index);

    // Get questions for the segment
    const targetSegment = segments[segment_index];
    const questions = await getSegmentQuestions(targetSegment.id, mapping_id);

    // If segment was already started/completed, restore saved answers and time remaining
    let progress = await AssessmentSegmentProgress.findByMappingAndSegment(mapping_id, targetSegment.id);
    const wasNotStarted = !progress || progress.status === 'NOT_STARTED';

    if (wasNotStarted) {
      await AssessmentSegmentProgress.startSegment(
        mapping_id,
        targetSegment.id,
        targetSegment.segment_duration
      );
      progress = await AssessmentSegmentProgress.findByMappingAndSegment(mapping_id, targetSegment.id);
    }

    const savedAnswers = await UserQuestionAssignment.getSavedAnswers(mapping_id, targetSegment.id);

    let segmentTimeRemaining;
    if (wasNotStarted) {
      segmentTimeRemaining = targetSegment.segment_duration || 0;
    } else if ((progress?.time_remaining ?? 0) > 0) {
      segmentTimeRemaining = progress.time_remaining;
    } else if (progress?.started_at) {
      const segmentElapsed = Math.floor(
        (Date.now() - new Date(progress.started_at).getTime()) / 1000
      );
      segmentTimeRemaining = Math.max(0, (targetSegment.segment_duration || 0) - segmentElapsed);
    } else {
      segmentTimeRemaining = targetSegment.segment_duration || 0;
    }

    res.json({
      segment_index,
      segment: targetSegment,
      questions,
      segment_duration: targetSegment.segment_duration,
      segment_time_remaining: segmentTimeRemaining,
      saved_answers: savedAnswers
    });
  } catch (error) {
    console.error('Error switching segment:', error);
    res.status(500).json({ error: 'Failed to switch segment' });
  }
};


// Helper: attach languages/code templates to programming questions for the take UI
const buildProgrammingQuestionForTake = async (pqRow, assignment, segment, testCaseRows) => {
  let allowedLanguages = await ProgrammingQuestion.getLanguages(pqRow.id);
  let codeTemplates = await ProgrammingQuestion.getCodeTemplates(pqRow.id);

  const segmentRestriction = AssessmentSegment.parseAllowedLanguageIds(segment?.allowed_language_ids);
  if (segmentRestriction) {
    const allowedSet = new Set(segmentRestriction);
    allowedLanguages = allowedLanguages.filter((lang) => allowedSet.has(lang.id));
    codeTemplates = codeTemplates.filter((template) => allowedSet.has(template.language_id));
  }

  return {
    ...pqRow,
    question_type: 'PROGRAMMING',
    programming_question_id: pqRow.id,
    problem_statement: pqRow.name || pqRow.description,
    sequence_order: assignment.sequence_order,
    weightage: assignment.weightage,
    positive_marks: pqRow.positive_marks || pqRow.points || 0,
    negative_marks: pqRow.negative_marks || 0,
    neutral_marks: pqRow.neutral_marks || 0,
    allowed_languages: allowedLanguages,
    code_templates: codeTemplates.map((template) => ({
      language_id: template.language_id,
      language_name: template.language_name,
      template_code: template.template_code,
      solution_code: template.solution_code
    })),
    test_cases: (testCaseRows || []).map((tc) => ({
      id: tc.id,
      input: tc.input,
      expected_output: tc.expected_result,
      description: tc.description,
      is_hidden: tc.is_hidden,
      points: tc.weight
    }))
  };
};

// Deterministic seeded shuffle: stable per (user attempt + question) so a candidate sees a
// consistent order across reloads/resumes, but different candidates get different orders.
// MCQ answers are stored/scored by option id, so reordering the display is always safe.
const seededShuffle = (array, seedStr) => {
  const arr = [...array];
  // xmur3 string hash -> 32-bit seed
  let h = 1779033703 ^ String(seedStr).length;
  for (let i = 0; i < String(seedStr).length; i++) {
    h = Math.imul(h ^ String(seedStr).charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let seed = (h ^= h >>> 16) >>> 0;
  // mulberry32 PRNG
  const rand = () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

// Helper function to get segment questions
const getSegmentQuestions = async (segmentId, mappingId) => {
  const assignments = await UserQuestionAssignment.getByMappingAndSegment(mappingId, segmentId);

  let shuffleOptionsInMcq = false;
  try {
    const [cfgRows] = await pool.execute(
      `SELECT qc.shuffle_options_in_mcq
       FROM question_configs qc
       JOIN assessment_user_mappings aum ON aum.assessment_administrator_id = qc.assessment_administrator_id
       WHERE aum.id = ?`,
      [mappingId]
    );
    shuffleOptionsInMcq = !!(cfgRows[0] && cfgRows[0].shuffle_options_in_mcq);
  } catch (e) {
    shuffleOptionsInMcq = false;
  }

  return loadQuestionsForSegmentTake({
    segmentId,
    mappingId,
    questionAssignments: assignments,
    shuffleOptionsInMcq,
    seededShuffleFn: seededShuffle
  });
};

// =====================================================
// RANDOM FETCH CRITERIA
// =====================================================

/**
 * Add random fetch criteria
 */
const addRandomFetchCriteria = async (req, res) => {
  try {
    const {
      assessment_segment_id,
      question_type,
      question_bank_id,
      total_questions,
      easy_count,
      medium_count,
      hard_count,
      topics,
      tags
    } = req.body;

    const id = await RandomFetchCriteria.create({
      assessment_segment_id,
      question_type,
      question_bank_id,
      total_questions,
      easy_count,
      medium_count,
      hard_count,
      topics,
      tags
    });

    res.status(201).json({
      message: 'Random fetch criteria added successfully',
      id
    });
  } catch (error) {
    console.error('Error adding random fetch criteria:', error);
    res.status(500).json({ error: 'Failed to add random fetch criteria' });
  }
};

/**
 * Get random fetch criteria for segment
 */
const getRandomFetchCriteria = async (req, res) => {
  try {
    const { segment_id } = req.params;
    const criteria = await RandomFetchCriteria.findBySegmentId(segment_id);
    res.json(criteria);
  } catch (error) {
    console.error('Error fetching random fetch criteria:', error);
    res.status(500).json({ error: 'Failed to fetch criteria' });
  }
};

/**
 * Update random fetch criteria
 */
const updateRandomFetchCriteria = async (req, res) => {
  try {
    const { id } = req.params;
    await RandomFetchCriteria.update(id, req.body);
    res.json({ message: 'Criteria updated successfully' });
  } catch (error) {
    console.error('Error updating random fetch criteria:', error);
    res.status(500).json({ error: 'Failed to update criteria' });
  }
};

/**
 * Delete random fetch criteria
 */
const deleteRandomFetchCriteria = async (req, res) => {
  try {
    const { id } = req.params;
    await RandomFetchCriteria.delete(id);
    res.json({ message: 'Criteria deleted successfully' });
  } catch (error) {
    console.error('Error deleting random fetch criteria:', error);
    res.status(500).json({ error: 'Failed to delete criteria' });
  }
};

module.exports = {
  // Assessment
  createAssessment,
  getAssessments,
  getAssessment,
  updateAssessment,
  deleteAssessment,
  updateAssessmentStatus,
  duplicateAssessment,
  
  // Segment
  createSegment,
  getSegments,
  getSegment,
  updateSegment,
  deleteSegment,
  reorderSegment,
  
  // Segment Questions
  addProgrammingQuestion,
  removeProgrammingQuestion,
  updateProgrammingQuestion,
  addMCQQuestion,
  removeMCQQuestion,
  updateMCQQuestion,
  
  // Administrator
  createAdministrator,
  getAdministrators,
  getAdministrator,
  updateAdministrator,
  updateAdministratorStatus,
  deleteAdministrator,
  
  // User Mapping
  inviteUsers,
  getEligibleStudents,
  getUserMappings,
  downloadAssessmentReport,
  allowReattempt,
  allowReattemptForAll,
  regradeSavedCodeForAdministrator,
  retakeAssessment,
  refreshViolation,
  extendTime,
  deleteUserMapping,
  sendInvitation,
  getInvitationSummary,
  sendAllInvitations,
  getMyAssessments,
  getStartInfo,
  startAssessment,
  getAssessmentTake,
  getAssessmentQuestions,
  submitAssessment,
  updateProgress,
  logProctoringEvent,
  submitFeedback,
  getAssessmentResult,
  incrementResumeCount,
  saveAnswer,
  saveProgress,
  submitCode,
  nextSegment,
  switchSegment,
  
  // Random Fetch Criteria
  addRandomFetchCriteria,
  getRandomFetchCriteria,
  updateRandomFetchCriteria,
  deleteRandomFetchCriteria
};
