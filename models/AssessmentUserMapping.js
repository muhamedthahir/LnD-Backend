const pool = require('../config/db');
const ensureColumns = require('../utils/ensureColumns');
const { v4: uuidv4 } = require('uuid');
const { resolveSegmentQuestionWeight } = require('../utils/assessmentScoring');
const { isAssessmentExpired, isAssessmentNotStartedYet } = require('../utils/assessmentConfigUtils');
const { AssessmentSegmentProgress } = require('./AssessmentConfigs');
const { isReleased } = require('../utils/resultRelease');

class AssessmentUserMapping {
  /**
   * Create assessment_user_mappings table if it doesn't exist
   */
  static async createTable() {
    const createTableSQL = `
      CREATE TABLE IF NOT EXISTS assessment_user_mappings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        unique_id VARCHAR(50) UNIQUE NOT NULL,
        assessment_administrator_id INT NOT NULL,
        user_id INT NOT NULL,
        status ENUM('INVITED', 'NOT_STARTED', 'IN_PROGRESS', 'COMPLETED', 'ABANDONED', 'EXPIRED', 'DISQUALIFIED') DEFAULT 'INVITED',
        attempt_number INT DEFAULT 1,
        mail_sent_at DATETIME DEFAULT NULL,
        assessment_started_time DATETIME DEFAULT NULL,
        assessment_ended_time DATETIME DEFAULT NULL,
        submitted_at DATETIME DEFAULT NULL,
        total_time_worked INT DEFAULT 0,
        current_segment_index INT DEFAULT 0,
        current_question_index INT DEFAULT 0,
        time_remaining INT DEFAULT 0,
        segment_time_remaining INT DEFAULT 0,
        last_activity_at DATETIME DEFAULT NULL,
        resume_count INT DEFAULT 0,
        attempt_count INT DEFAULT 1,
        total_score DECIMAL(10,2) DEFAULT 0,
        max_possible_score DECIMAL(10,2) DEFAULT 0,
        percentage_score DECIMAL(5,2) DEFAULT 0,
        passed BOOLEAN DEFAULT FALSE,
        segment_wise_scores JSON DEFAULT NULL,
        ip_address VARCHAR(45) DEFAULT NULL,
        browser_info VARCHAR(500) DEFAULT NULL,
        tab_switch_count INT DEFAULT 0,
        refresh_violation_count INT DEFAULT 1,
        feedback_rating INT DEFAULT NULL,
        feedback_comment TEXT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        
        UNIQUE KEY unique_user_attempt (user_id, assessment_administrator_id, attempt_number),
        INDEX idx_administrator (assessment_administrator_id),
        INDEX idx_user (user_id),
        INDEX idx_status (status),
        INDEX idx_unique_id (unique_id),
        
        FOREIGN KEY (assessment_administrator_id) REFERENCES assessment_administrators(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `;
    
    try {
      await pool.execute(createTableSQL);
      console.log('AssessmentUserMapping table created or already exists');
      
      // Add missing columns for existing installations
      await this.addMissingColumns();
    } catch (error) {
      console.error('Error creating assessment_user_mappings table:', error);
      throw error;
    }
  }

  /**
   * Add missing columns to existing table
   */
  static async addMissingColumns() {
    const columnsToAdd = [
      { name: 'current_question_index', definition: 'INT DEFAULT 0' },
      { name: 'time_remaining', definition: 'INT DEFAULT 0' },
      { name: 'segment_time_remaining', definition: 'INT DEFAULT 0' },
      { name: 'attempt_count', definition: 'INT DEFAULT 1' },
      { name: 'total_time_worked', definition: 'INT DEFAULT 0' },
      { name: 'refresh_violation_count', definition: 'INT DEFAULT 1' },
      { name: 'last_answer_saved_at', definition: 'DATETIME DEFAULT NULL' }
    ];

    await ensureColumns(pool, 'assessment_user_mappings', columnsToAdd);
  }

  /**
   * Generate unique ID
   */
  static generateUniqueId() {
    return `AUM-${uuidv4().substring(0, 8).toUpperCase()}`;
  }

  /**
   * Safely parse JSON
   */
  static safeJsonParse(value, defaultValue = null) {
    if (!value || value === '' || value === 'null') return defaultValue;
    try {
      return typeof value === 'string' ? JSON.parse(value) : value;
    } catch (e) {
      return defaultValue;
    }
  }

  /**
   * Create a new user mapping (invite user)
   */
  static async create(mappingData) {
    const {
      assessment_administrator_id,
      user_id,
      status = 'INVITED'
    } = mappingData;

    const unique_id = this.generateUniqueId();

    // Check max attempts
    const { AccessConfig } = require('./AssessmentConfigs');
    const accessConfig = await AccessConfig.findByAdminId(assessment_administrator_id);
    const maxAttempts = accessConfig?.max_attempts || 1;

    // Get current attempt count
    const [attempts] = await pool.execute(
      'SELECT MAX(attempt_number) as max_attempt FROM assessment_user_mappings WHERE assessment_administrator_id = ? AND user_id = ?',
      [assessment_administrator_id, user_id]
    );
    const attemptNumber = (attempts[0].max_attempt || 0) + 1;

    if (attemptNumber > maxAttempts) {
      throw new Error(`Maximum attempts (${maxAttempts}) exceeded for this user`);
    }

    try {
      const [result] = await pool.execute(
        `INSERT INTO assessment_user_mappings 
         (unique_id, assessment_administrator_id, user_id, status, attempt_number)
         VALUES (?, ?, ?, ?, ?)`,
        [unique_id, assessment_administrator_id, user_id, status, attemptNumber]
      );
      
      return {
        id: result.insertId,
        unique_id,
        attempt_number: attemptNumber
      };
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        throw new Error('User already has an attempt for this assessment');
      }
      throw error;
    }
  }

  /**
   * Bulk invite users
   */
  static async bulkInvite(administratorId, userIds, college = null) {
    const results = { success: [], skipped: [], failed: [] };
    for (const userId of new Set(userIds.map(Number))) {
      try {
        const [[user]] = await pool.execute(
          'SELECT id FROM users WHERE id = ? AND role = ? AND (? IS NULL OR college_name = ?)',
          [userId, 'student', college, college]
        );
        if (!user) {
          results.failed.push({ user_id: userId, error: 'Student is unavailable in this institution' });
          continue;
        }
        const [insert] = await pool.execute(
          `INSERT INTO assessment_user_mappings (unique_id, assessment_administrator_id, user_id, status, attempt_number)
           SELECT ?, ?, ?, 'INVITED', 1 WHERE NOT EXISTS (
             SELECT 1 FROM assessment_user_mappings WHERE assessment_administrator_id = ? AND user_id = ?
           )`,
          [this.generateUniqueId(), administratorId, userId, administratorId, userId]
        );
        if (insert.affectedRows) results.success.push({ user_id: userId, mapping_id: insert.insertId });
        else results.skipped.push({ user_id: userId, reason: 'Already registered' });
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
          const [[existing]] = await pool.execute(
            'SELECT id FROM assessment_user_mappings WHERE assessment_administrator_id = ? AND user_id = ? LIMIT 1',
            [administratorId, userId]
          );
          if (existing) {
            results.skipped.push({ user_id: userId, reason: 'Already registered' });
            continue;
          }
        }
        results.failed.push({ user_id: userId, error: 'Unable to register student' });
      }
    }
    return results;
  }

  static async eligibleStudents(administratorId, { college, search = '', page = 1, pageSize = 25 }) {
    const offset = (page - 1) * pageSize;
    const params = [college, administratorId, `%${search}%`, `%${search}%`, `%${search}%`];
    const where = `FROM users u WHERE u.role = 'student' AND u.college_name = ?
      AND NOT EXISTS (SELECT 1 FROM assessment_user_mappings m WHERE m.assessment_administrator_id = ? AND m.user_id = u.id)
      AND (u.name LIKE ? OR u.email LIKE ? OR u.roll_number LIKE ?)`;
    const [[{ total }]] = await pool.execute('SELECT COUNT(*) AS total ' + where, params);
    const [users] = await pool.execute(
      'SELECT u.id, u.name, u.email, u.roll_number, u.college_name ' + where +
      ` ORDER BY u.name, u.email, u.id LIMIT ${pageSize} OFFSET ${offset}`, params
    );
    return { users, total, page, pageSize };
  }

  /**
   * Find mapping by ID
   */
  static async findById(id) {
    const [rows] = await pool.execute(
      `SELECT aum.*,
              u.name as user_name, u.email as user_email,
              aa.display_name as administrator_name,
              a.title as assessment_title
       FROM assessment_user_mappings aum
       JOIN users u ON aum.user_id = u.id
       JOIN assessment_administrators aa ON aum.assessment_administrator_id = aa.id
       JOIN assessments a ON aa.assessment_id = a.id
       WHERE aum.id = ?`,
      [id]
    );
    
    if (rows[0]) {
      rows[0].segment_wise_scores = this.safeJsonParse(rows[0].segment_wise_scores);
    }
    
    return rows[0] || null;
  }

  /**
   * Find mapping by unique_id
   */
  static async findByUniqueId(unique_id) {
    const [rows] = await pool.execute(
      'SELECT id FROM assessment_user_mappings WHERE unique_id = ?',
      [unique_id]
    );
    if (!rows[0]) return null;
    return this.findById(rows[0].id);
  }

  /**
   * Get mappings for an administrator with pagination
   */
  static async getByAdministratorId(assessment_administrator_id, { search, status, page = 1, pageSize = 10 }) {
    let query = `
      SELECT aum.*,
             u.name as user_name, u.email as user_email
      FROM assessment_user_mappings aum
      JOIN users u ON aum.user_id = u.id
      WHERE aum.assessment_administrator_id = ?
        AND aum.attempt_number = (SELECT MAX(latest.attempt_number) FROM assessment_user_mappings latest WHERE latest.assessment_administrator_id = aum.assessment_administrator_id AND latest.user_id = aum.user_id)
    `;
    const params = [assessment_administrator_id];

    if (search) {
      query += ' AND (u.name LIKE ? OR u.email LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }

    if (status) {
      if (status === 'completed') {
        query += ' AND aum.status IN (?, ?)';
        params.push('COMPLETED', 'SUBMITTED');
      } else if (status === 'pending') {
        query += ' AND aum.status IN (?, ?, ?)';
        params.push('NOT_STARTED', 'INVITED', 'PENDING');
      } else if (status === 'inprogress') {
        query += ' AND aum.status = ?';
        params.push('IN_PROGRESS');
      } else if (status === 'disqualified') {
        query += ' AND aum.status = ?';
        params.push('DISQUALIFIED');
      } else {
        query += ' AND aum.status = ?';
        params.push(status);
      }
    }

    // Count all latest attempts for this configuration, independent of the filters.
    const [[totals]] = await pool.execute(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(status IN ('NOT_STARTED','INVITED','PENDING')), 0) AS pending,
             COALESCE(SUM(status = 'IN_PROGRESS'), 0) AS inprogress,
             COALESCE(SUM(status IN ('COMPLETED','SUBMITTED')), 0) AS completed,
             COALESCE(SUM(status = 'DISQUALIFIED'), 0) AS disqualified
      FROM assessment_user_mappings aum
      WHERE aum.assessment_administrator_id = ?
        AND aum.attempt_number = (SELECT MAX(latest.attempt_number) FROM assessment_user_mappings latest
          WHERE latest.assessment_administrator_id = aum.assessment_administrator_id AND latest.user_id = aum.user_id)
    `, [assessment_administrator_id]);
    const [countRows] = await pool.execute(query.replace(`SELECT aum.*,
             u.name as user_name, u.email as user_email`, 'SELECT COUNT(*) as total'), params);
    const total = countRows[0].total;
    page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
    query += ' ORDER BY u.name, u.email, u.id';
    query += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
    const [latestRows] = await pool.execute(query, params);
    const userIds = latestRows.map(row => row.user_id);
    const [rows] = userIds.length ? await pool.execute(`SELECT aum.*, u.name as user_name, u.email as user_email FROM assessment_user_mappings aum JOIN users u ON aum.user_id = u.id WHERE aum.assessment_administrator_id = ? AND aum.user_id IN (${userIds.map(() => '?').join(',')}) ORDER BY u.name, u.email, u.id, aum.attempt_number DESC`, [assessment_administrator_id, ...userIds]) : [[]];
    const mappings = rows.map(row => ({
      ...row,
      segment_wise_scores: this.safeJsonParse(row.segment_wise_scores)
    }));

    return {
      mappings,
      totals,
      total,
      page: parseInt(page),
      pageSize: parseInt(pageSize),
      totalPages: Math.ceil(total / pageSize)
    };
  }

  /**
   * Get user's assessments (returns only the latest attempt per assessment with total attempts count)
   */
  static async getByUserId(user_id, { status, page = 1, pageSize = 10 }) {
    const offset = (page - 1) * pageSize;
    
    // First, get the latest attempt for each assessment_administrator_id
    // Using a subquery to get max attempt_number per assessment_administrator
    let query = `
      SELECT aum.*,
             aum.id as user_mapping_id,
             aa.display_name as administrator_name,
             a.title as assessment_title, a.description as assessment_description,
             tc.total_time, tc.start_date_time, tc.end_date_time,
             ac.max_attempts,
             attempt_counts.total_attempts,
             attempt_counts.max_attempt
      FROM assessment_user_mappings aum
      JOIN assessment_administrators aa ON aum.assessment_administrator_id = aa.id
      JOIN assessments a ON aa.assessment_id = a.id
      LEFT JOIN timing_configs tc ON aa.id = tc.assessment_administrator_id
      LEFT JOIN access_configs ac ON aa.id = ac.assessment_administrator_id
      JOIN (
        SELECT assessment_administrator_id, user_id, 
               COUNT(*) as total_attempts, 
               MAX(attempt_number) as max_attempt
        FROM assessment_user_mappings
        WHERE user_id = ?
        GROUP BY assessment_administrator_id, user_id
      ) attempt_counts ON aum.assessment_administrator_id = attempt_counts.assessment_administrator_id 
                       AND aum.user_id = attempt_counts.user_id
      WHERE aum.user_id = ? 
        AND aa.status = 'ACTIVE'
        AND aum.attempt_number = attempt_counts.max_attempt
    `;
    const params = [user_id, user_id];

    if (status) {
      if (status === 'PENDING') {
        query += ' AND aum.status IN (\'INVITED\', \'NOT_STARTED\')';
      } else {
        query += ' AND aum.status = ?';
        params.push(status);
      }
    }

    // Get total count - count distinct assessments for this user
    const countQuery = `
      SELECT COUNT(DISTINCT aum.assessment_administrator_id) as total
      FROM assessment_user_mappings aum
      JOIN assessment_administrators aa ON aum.assessment_administrator_id = aa.id
      WHERE aum.user_id = ? AND aa.status = 'ACTIVE'
    `;
    const [countRows] = await pool.execute(countQuery, [user_id]);
    const total = countRows[0].total;

    // Get paginated results
    query += ' ORDER BY aum.created_at DESC, aum.id DESC';
    query += ` LIMIT ${parseInt(pageSize)} OFFSET ${parseInt(offset)}`;
    const [rows] = await pool.execute(query, params);

    const adminIds = rows.map(row => row.assessment_administrator_id);
    const [configs] = adminIds.length ? await pool.execute(
      `SELECT * FROM scoring_configs WHERE assessment_administrator_id IN (${adminIds.map(() => '?').join(',')})`,
      adminIds
    ) : [[]];
    const configById = new Map(configs.map(config => [config.assessment_administrator_id, config]));
    const mappings = rows.map(row => {
      const config = configById.get(row.assessment_administrator_id);
      const finished = ['COMPLETED', 'SUBMITTED', 'DISQUALIFIED'].includes(row.status);
      const resultsAvailable = finished && isReleased(config?.show_score_at_end, config?.show_score_scheduled_time);
      const totalAttempts = Number(row.total_attempts || 1);
      const maxAttempts = Number(row.max_attempts || 1);
      return {
        id: row.user_mapping_id,
        user_mapping_id: row.user_mapping_id,
        completed_at: row.submitted_at || row.assessment_ended_time,
        administrator_name: row.administrator_name,
        assessment_title: row.assessment_title,
        assessment_description: row.assessment_description,
        status: row.status,
        total_time: row.total_time,
        start_date_time: row.start_date_time,
        end_date_time: row.end_date_time,
        results_available: resultsAvailable,
        score: resultsAvailable ? Number(row.percentage_score) : null,
        passed: resultsAvailable ? row.status !== 'DISQUALIFIED' && Boolean(row.passed) : null,
        total_attempts: totalAttempts,
        max_attempts: maxAttempts,
        current_attempt: row.attempt_number || 1,
        can_retake: finished && totalAttempts < maxAttempts && !isAssessmentExpired(row.end_date_time),
        can_start: !isAssessmentNotStartedYet(row.start_date_time) && !isAssessmentExpired(row.end_date_time)
      };
    });

    return {
      assessments: mappings,
      total,
      page: parseInt(page),
      pageSize: parseInt(pageSize),
      totalPages: Math.ceil(total / pageSize)
    };
  }

  /**
   * Start assessment
   */
  static async startAssessment(id, { ip_address, browser_info }) {
    const mapping = await this.findById(id);
    if (!mapping) throw new Error('Mapping not found');

    // Check if already started - allow starting from INVITED or NOT_STARTED
    if (mapping.status === 'IN_PROGRESS') {
      throw new Error('Assessment already in progress');
    }

    if (mapping.status === 'COMPLETED' || mapping.status === 'SUBMITTED') {
      throw new Error('Assessment already completed');
    }

    // Allow starting from INVITED, NOT_STARTED, or PAUSED
    if (!['INVITED', 'NOT_STARTED', 'PAUSED'].includes(mapping.status)) {
      throw new Error(`Cannot start assessment from ${mapping.status} status`);
    }

    // Check timing
    const [timingConfig] = await pool.execute(
      'SELECT * FROM timing_configs WHERE assessment_administrator_id = ?',
      [mapping.assessment_administrator_id]
    );

    let totalTime = 0;
    if (timingConfig[0]) {
      if (timingConfig[0].start_date_time && isAssessmentNotStartedYet(timingConfig[0].start_date_time)) {
        throw new Error('Assessment has not started yet');
      }
      if (timingConfig[0].end_date_time && isAssessmentExpired(timingConfig[0].end_date_time)) {
        throw new Error('Assessment has expired');
      }
      totalTime = timingConfig[0].total_time || 0;
    }

    // Get first segment duration for initial segment_time_remaining
    const [admin] = await pool.execute(
      'SELECT assessment_id FROM assessment_administrators WHERE id = ?',
      [mapping.assessment_administrator_id]
    );
    const [segments] = await pool.execute(
      'SELECT segment_duration FROM assessment_segments WHERE assessment_id = ? ORDER BY sequence_order LIMIT 1',
      [admin[0].assessment_id]
    );
    const firstSegmentDuration = segments[0]?.segment_duration || 0;

    // Check if this is a re-attempt (already has an attempt)
    const isReAttempt = mapping.assessment_started_time !== null;

    // Single-flight, once per process; never issue repeated ALTERs on every start.
    await this.addMissingColumns();

    await pool.execute(
      `UPDATE assessment_user_mappings SET
         status = 'IN_PROGRESS',
         assessment_started_time = COALESCE(assessment_started_time, NOW()),
         last_activity_at = NOW(),
         last_answer_saved_at = NOW(),
         ip_address = ?,
         browser_info = ?,
         time_remaining = CASE WHEN time_remaining > 0 THEN time_remaining ELSE ? END,
         segment_time_remaining = CASE WHEN segment_time_remaining > 0 THEN segment_time_remaining ELSE ? END,
         attempt_count = attempt_count + CASE WHEN ? THEN 1 ELSE 0 END
       WHERE id = ?`,
      [ip_address, browser_info, totalTime, firstSegmentDuration, isReAttempt, id]
    );

    // Assign questions to user
    await this.assignQuestionsToUser(id);

    return this.findById(id);
  }

  /**
   * Assign questions to user when test starts
   */
  static async assignQuestionsToUser(mapping_id) {
    const mapping = await this.findById(mapping_id);
    if (!mapping) throw new Error('Mapping not found');

    // Get question config
    const [questionConfig] = await pool.execute(
      'SELECT * FROM question_configs WHERE assessment_administrator_id = ?',
      [mapping.assessment_administrator_id]
    );

    const config = questionConfig[0] || {};

    // Get administrator to get assessment_id
    const [admin] = await pool.execute(
      'SELECT assessment_id FROM assessment_administrators WHERE id = ?',
      [mapping.assessment_administrator_id]
    );

    // Get segments
    const [segments] = await pool.execute(
      'SELECT * FROM assessment_segments WHERE assessment_id = ? ORDER BY sequence_order',
      [admin[0].assessment_id]
    );

    for (const segment of segments) {
      let programmingQuestions = [];
      let mcqQuestions = [];

      if (config.fetch_random_question) {
        // Fetch random questions
        const result = await this.fetchRandomQuestionsForSegment(segment.id, mapping_id);
        programmingQuestions = result.programming || [];
        mcqQuestions = result.mcq || [];
        console.log(`Segment ${segment.id} (${segment.name}): Fetched ${programmingQuestions.length} programming, ${mcqQuestions.length} MCQ questions (random)`);
      } else {
        // Get static questions from segment
        try {
          const [pq] = await pool.execute(
            `SELECT spq.*, q.points as default_weightage, pq.id as programming_question_id
             FROM segment_programming_questions spq
             JOIN programming_questions pq ON spq.programming_question_id = pq.id
             JOIN questions q ON pq.question_id = q.id
             WHERE spq.assessment_segment_id = ?
             ORDER BY spq.sequence_order`,
            [segment.id]
          );
          console.log(`Segment ${segment.id} (${segment.name}): Raw programming questions query returned ${pq.length} rows`);
          programmingQuestions = pq.map(q => ({
            question_id: q.programming_question_id,
            sequence_order: q.sequence_order || 1,
            weightage: resolveSegmentQuestionWeight(q),
            is_from_random_fetch: false
          }));
        } catch (error) {
          console.error(`Error fetching programming questions for segment ${segment.id}:`, error);
          programmingQuestions = [];
        }

        try {
          const [mq] = await pool.execute(
            `SELECT smq.*, q.points as default_weightage, mq.id as mcq_question_id
             FROM segment_mcq_questions smq
             JOIN mcq_multiselect_questions mq ON smq.mcq_question_id = mq.id
             JOIN questions q ON mq.question_id = q.id
             WHERE smq.assessment_segment_id = ?
             ORDER BY smq.sequence_order`,
            [segment.id]
          );
          console.log(`Segment ${segment.id} (${segment.name}): Raw MCQ questions query returned ${mq.length} rows`);
          mcqQuestions = mq.map(q => ({
            question_id: q.mcq_question_id,
            sequence_order: q.sequence_order || 1,
            weightage: resolveSegmentQuestionWeight(q),
            is_from_random_fetch: false
          }));
        } catch (error) {
          console.error(`Error fetching MCQ questions for segment ${segment.id}:`, error);
          mcqQuestions = [];
        }
        
        console.log(`Segment ${segment.id} (${segment.name}): Found ${programmingQuestions.length} programming, ${mcqQuestions.length} MCQ questions (static)`);
        
        // Debug: Check if questions exist in segment tables
        const [checkProg] = await pool.execute(
          'SELECT COUNT(*) as count FROM segment_programming_questions WHERE assessment_segment_id = ?',
          [segment.id]
        );
        const [checkMCQ] = await pool.execute(
          'SELECT COUNT(*) as count FROM segment_mcq_questions WHERE assessment_segment_id = ?',
          [segment.id]
        );
        console.log(`Segment ${segment.id} (${segment.name}): Database has ${checkProg[0]?.count || 0} programming and ${checkMCQ[0]?.count || 0} MCQ questions in segment tables`);
      }

      // Warn if segment has no questions
      if (programmingQuestions.length === 0 && mcqQuestions.length === 0) {
        console.warn(`WARNING: Segment ${segment.id} (${segment.name}) has no questions assigned!`);
      }

      // Randomize if needed
      if (config.randomize_question_to_users && (programmingQuestions.length > 0 || mcqQuestions.length > 0)) {
        programmingQuestions = this.shuffleArray(programmingQuestions);
        mcqQuestions = this.shuffleArray(mcqQuestions);
        
        // Re-assign sequence orders
        programmingQuestions.forEach((q, i) => q.sequence_order = i + 1);
        mcqQuestions.forEach((q, i) => q.sequence_order = programmingQuestions.length + i + 1);
      }

      // Check if questions are already assigned for this segment
      const [existingAssignments] = await pool.execute(
        'SELECT COUNT(*) as count FROM user_question_assignments WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?',
        [mapping_id, segment.id]
      );

      // Only insert if no assignments exist
      if (existingAssignments[0].count === 0) {
        // Insert question assignments
        for (const q of programmingQuestions) {
          try {
            await pool.execute(
              `INSERT IGNORE INTO user_question_assignments 
               (assessment_user_mapping_id, assessment_segment_id, question_type, question_id, sequence_order, weightage, is_from_random_fetch)
               VALUES (?, ?, 'PROGRAMMING', ?, ?, ?, ?)`,
              [mapping_id, segment.id, q.question_id, q.sequence_order, q.weightage, q.is_from_random_fetch]
            );
          } catch (error) {
            console.error(`Error inserting programming question ${q.question_id} for segment ${segment.id}:`, error);
          }
        }

        for (const q of mcqQuestions) {
          try {
            await pool.execute(
              `INSERT IGNORE INTO user_question_assignments 
               (assessment_user_mapping_id, assessment_segment_id, question_type, question_id, sequence_order, weightage, is_from_random_fetch)
               VALUES (?, ?, 'MCQ', ?, ?, ?, ?)`,
              [mapping_id, segment.id, q.question_id, q.sequence_order, q.weightage, q.is_from_random_fetch]
            );
          } catch (error) {
            console.error(`Error inserting MCQ question ${q.question_id} for segment ${segment.id}:`, error);
          }
        }
        
        // Verify assignments were created
        const [verifyAssignments] = await pool.execute(
          'SELECT COUNT(*) as count FROM user_question_assignments WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?',
          [mapping_id, segment.id]
        );
        console.log(`Segment ${segment.id} (${segment.name}): Created ${verifyAssignments[0].count} question assignments`);
      } else {
        console.log(`Segment ${segment.id} (${segment.name}): Questions already assigned (${existingAssignments[0].count} existing)`);
      }

      // Create or update segment progress
      const totalQuestions = programmingQuestions.length + mcqQuestions.length;
      await pool.execute(
        `INSERT INTO assessment_segment_progress 
         (assessment_user_mapping_id, assessment_segment_id, status, time_allocated, total_questions)
         VALUES (?, ?, 'NOT_STARTED', ?, ?)
         ON DUPLICATE KEY UPDATE 
         time_allocated = VALUES(time_allocated),
         total_questions = VALUES(total_questions)`,
        [mapping_id, segment.id, segment.segment_duration || 0, totalQuestions]
      );
    }

    // Calculate max possible score
    const [maxScore] = await pool.execute(
      'SELECT SUM(weightage) as total FROM user_question_assignments WHERE assessment_user_mapping_id = ?',
      [mapping_id]
    );

    await pool.execute(
      'UPDATE assessment_user_mappings SET max_possible_score = ? WHERE id = ?',
      [maxScore[0].total || 0, mapping_id]
    );
  }

  /**
   * Count programming vs MCQ questions in a segment's manual pool.
   */
  static async getSegmentPoolCounts(segment_id) {
    const [[prog]] = await pool.execute(
      'SELECT COUNT(*) as total FROM segment_programming_questions WHERE assessment_segment_id = ?',
      [segment_id]
    );
    const [[mcq]] = await pool.execute(
      'SELECT COUNT(*) as total FROM segment_mcq_questions WHERE assessment_segment_id = ?',
      [segment_id]
    );
    return {
      programming: prog?.total || 0,
      mcq: mcq?.total || 0
    };
  }

  /**
   * Pick the question type for random fetch. Corrects misconfigured criteria
   * (e.g. MCQ type on a programming-only segment pool).
   */
  static resolveQuestionType(criteria, poolCounts, segment = null) {
    const requested = criteria?.question_type;
    if (segment?.question_source === 'BANK') {
      return requested || 'MCQ';
    }
    const poolTotal = (poolCounts?.programming || 0) + (poolCounts?.mcq || 0);
    if (poolTotal === 0) {
      return requested || 'MCQ';
    }
    if (requested === 'PROGRAMMING' && poolCounts.programming > 0) return 'PROGRAMMING';
    if (requested === 'MCQ' && poolCounts.mcq > 0) return 'MCQ';
    if (poolCounts.programming > 0 && poolCounts.mcq === 0) return 'PROGRAMMING';
    if (poolCounts.mcq > 0 && poolCounts.programming === 0) return 'MCQ';
    return requested || (poolCounts.programming > poolCounts.mcq ? 'PROGRAMMING' : 'MCQ');
  }

  /**
   * Fetch random questions for a segment
   */
  static async fetchRandomQuestionsForSegment(segment_id, mapping_id) {
    const result = { programming: [], mcq: [] };

    // Load the segment to know its question source (POOL vs BANK vs legacy)
    const [segmentRows] = await pool.execute(
      'SELECT id, question_source, question_bank_id FROM assessment_segments WHERE id = ?',
      [segment_id]
    );
    const segment = segmentRows[0] || { id: segment_id, question_source: null, question_bank_id: null };

    const poolCounts = await this.getSegmentPoolCounts(segment_id);

    // Get random fetch criteria
    const [criteria] = await pool.execute(
      'SELECT * FROM random_fetch_criteria WHERE assessment_segment_id = ? AND is_active = TRUE',
      [segment_id]
    );

    for (const c of criteria) {
      const questionType = this.resolveQuestionType(c, poolCounts, segment);
      if (questionType !== c.question_type) {
        console.warn(
          `Segment ${segment_id}: random_fetch_criteria id ${c.id} has question_type=${c.question_type} ` +
          `but pool has ${poolCounts.programming} programming / ${poolCounts.mcq} MCQ — using ${questionType}`
        );
      }
      if (questionType === 'PROGRAMMING') {
        const questions = await this.fetchRandomProgrammingQuestions(c, mapping_id, segment);
        result.programming = questions;
      } else if (questionType === 'MCQ') {
        const questions = await this.fetchRandomMCQQuestions(c, mapping_id, segment);
        result.mcq = questions;
      }
    }

    return result;
  }

  /**
   * Build the source restriction (POOL vs BANK vs legacy criteria bank) shared by
   * the programming and MCQ random fetch helpers.
   *   - POOL  => restrict to the questions manually added to this segment
   *   - BANK  => restrict to the bank linked on the segment
   *   - legacy => fall back to the bank stored on the random_fetch_criteria row
   */
  static buildSourceRestriction({ segment, criteria, idColumn, poolTable, poolIdColumn }) {
    let clause = '';
    const params = [];
    if (segment && segment.question_source === 'POOL') {
      clause = ` AND ${idColumn} IN (SELECT ${poolIdColumn} FROM ${poolTable} WHERE assessment_segment_id = ?)`;
      params.push(segment.id);
    } else if (segment && segment.question_source === 'BANK' && segment.question_bank_id) {
      clause = ' AND q.question_bank_id = ?';
      params.push(segment.question_bank_id);
    } else if (criteria.question_bank_id) {
      // legacy segments without an explicit source
      clause = ' AND q.question_bank_id = ?';
      params.push(criteria.question_bank_id);
    }
    return { clause, params };
  }

  /**
   * Fetch random programming questions
   */
  static async fetchRandomProgrammingQuestions(criteria, mapping_id, segment = null) {
    const [levels] = await pool.execute(
      "SELECT id, LOWER(name) as name FROM levels WHERE LOWER(name) IN ('easy','medium','hard')"
    );
    const levelMap = levels.reduce((acc, level) => {
      acc[level.name] = level.id;
      return acc;
    }, {});

    let query = `SELECT pq.id, q.points as default_weightage,
                        spq.positive_marks, spq.weightage_override
                 FROM programming_questions pq
                 JOIN questions q ON pq.question_id = q.id
                 LEFT JOIN segment_programming_questions spq
                   ON spq.programming_question_id = pq.id
                   AND spq.assessment_segment_id = ?`;
    const params = [segment?.id || criteria.assessment_segment_id];
    query += ' WHERE 1=1';

    const restriction = this.buildSourceRestriction({
      segment,
      criteria,
      idColumn: 'pq.id',
      poolTable: 'segment_programming_questions',
      poolIdColumn: 'programming_question_id'
    });
    query += restriction.clause;
    params.push(...restriction.params);

    if (criteria.topics) {
      const topicIds = criteria.topics.split(',').map(t => t.trim());
      query += ` AND topic_id IN (${topicIds.map(() => '?').join(',')})`;
      params.push(...topicIds);
    }

    if (criteria.exclude_question_ids) {
      const excludeIds = criteria.exclude_question_ids.split(',').map(t => t.trim());
      query += ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})`;
      params.push(...excludeIds);
    }

    const questions = [];
    const totalQuestions = parseInt(criteria.total_questions, 10) || 0;
    const easy = criteria.easy_count;
    const medium = criteria.medium_count;
    const hard = criteria.hard_count;
    const countsProvided = [easy, medium, hard].every(v => v !== null && v !== undefined);
    const countsSum = (parseInt(easy, 10) || 0) + (parseInt(medium, 10) || 0) + (parseInt(hard, 10) || 0);

    // If counts are missing or don't match total, fetch any level to satisfy total
    if (totalQuestions > 0 && (!countsProvided || countsSum !== totalQuestions)) {
      const anyQuery = query + ` ORDER BY RAND() LIMIT ${totalQuestions}`;
      const [rows] = await pool.execute(anyQuery, params);
      return rows.map((q, i) => ({
        question_id: q.id,
        sequence_order: i + 1,
        weightage: resolveSegmentQuestionWeight(q),
        is_from_random_fetch: true
      }));
    }

    // Fetch by difficulty
    for (const [difficulty, count] of [['easy', easy], ['medium', medium], ['hard', hard]]) {
      const levelId = levelMap[difficulty];
      if (!levelId) continue;
      if ((parseInt(count, 10) || 0) > 0) {
        const diffQuery = query + ` AND q.level_id = ? ORDER BY RAND() LIMIT ${count}`;
        const [rows] = await pool.execute(diffQuery, [...params, levelId]);
        questions.push(...rows.map((q, i) => ({
          question_id: q.id,
          sequence_order: questions.length + i + 1,
          weightage: resolveSegmentQuestionWeight(q),
          is_from_random_fetch: true
        })));
      }
    }

    return questions;
  }

  /**
   * Fetch random MCQ questions
   */
  static async fetchRandomMCQQuestions(criteria, mapping_id, segment = null) {
    const [levels] = await pool.execute(
      "SELECT id, LOWER(name) as name FROM levels WHERE LOWER(name) IN ('easy','medium','hard')"
    );
    const levelMap = levels.reduce((acc, level) => {
      acc[level.name] = level.id;
      return acc;
    }, {});

    let query = `SELECT mq.id, q.points as weightage
                 FROM mcq_multiselect_questions mq
                 JOIN questions q ON mq.question_id = q.id
                 WHERE 1=1`;
    const params = [];

    const restriction = this.buildSourceRestriction({
      segment,
      criteria,
      idColumn: 'mq.id',
      poolTable: 'segment_mcq_questions',
      poolIdColumn: 'mcq_question_id'
    });
    query += restriction.clause;
    params.push(...restriction.params);

    if (criteria.topics) {
      const topicIds = criteria.topics.split(',').map(t => t.trim());
      query += ` AND topic_id IN (${topicIds.map(() => '?').join(',')})`;
      params.push(...topicIds);
    }

    if (criteria.exclude_question_ids) {
      const excludeIds = criteria.exclude_question_ids.split(',').map(t => t.trim());
      query += ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})`;
      params.push(...excludeIds);
    }

    const questions = [];
    const totalQuestions = parseInt(criteria.total_questions, 10) || 0;
    const easy = criteria.easy_count;
    const medium = criteria.medium_count;
    const hard = criteria.hard_count;
    const countsProvided = [easy, medium, hard].every(v => v !== null && v !== undefined);
    const countsSum = (parseInt(easy, 10) || 0) + (parseInt(medium, 10) || 0) + (parseInt(hard, 10) || 0);

    // If counts are missing or don't match total, fetch any level to satisfy total
    if (totalQuestions > 0 && (!countsProvided || countsSum !== totalQuestions)) {
      const anyQuery = query + ` ORDER BY RAND() LIMIT ${totalQuestions}`;
      const [rows] = await pool.execute(anyQuery, params);
      return rows.map((q, i) => ({
        question_id: q.id,
        sequence_order: i + 1,
        weightage: resolveSegmentQuestionWeight(q),
        is_from_random_fetch: true
      }));
    }

    // Fetch by difficulty
    for (const [difficulty, count] of [['easy', easy], ['medium', medium], ['hard', hard]]) {
      const levelId = levelMap[difficulty];
      if (!levelId) continue;
      if ((parseInt(count, 10) || 0) > 0) {
        const diffQuery = query + ` AND q.level_id = ? ORDER BY RAND() LIMIT ${count}`;
        const [rows] = await pool.execute(diffQuery, [...params, levelId]);
        questions.push(...rows.map((q, i) => ({
          question_id: q.id,
          sequence_order: questions.length + i + 1,
          weightage: resolveSegmentQuestionWeight(q),
          is_from_random_fetch: true
        })));
      }
    }

    return questions;
  }

  /**
   * Shuffle array (Fisher-Yates)
   */
  static shuffleArray(array) {
    const shuffled = [...array];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  }

  /**
   * Update progress/activity
   */
  static async updateActivity(id, data = {}) {
    const updates = ['last_activity_at = NOW()'];
    const params = [];

    if (data.current_segment_index !== undefined) {
      updates.push('current_segment_index = ?');
      params.push(data.current_segment_index);
    }

    if (data.total_time_worked !== undefined) {
      updates.push('total_time_worked = ?');
      params.push(data.total_time_worked);
    }

    if (data.tab_switch_count !== undefined) {
      updates.push('tab_switch_count = ?');
      params.push(data.tab_switch_count);
    }

    params.push(id);

    await pool.execute(
      `UPDATE assessment_user_mappings SET ${updates.join(', ')} WHERE id = ?`,
      params
    );
  }

  /**
   * Save progress (periodic auto-save of timer and position)
   */
  static async saveProgress(id, data) {
    const updates = ['last_activity_at = NOW()'];
    const params = [];

    if (data.current_segment_index !== undefined) {
      updates.push('current_segment_index = ?');
      params.push(data.current_segment_index);
    }

    if (data.time_remaining !== undefined) {
      updates.push('time_remaining = ?');
      params.push(data.time_remaining);
    }

    if (data.segment_time_remaining !== undefined) {
      updates.push('segment_time_remaining = ?');
      params.push(data.segment_time_remaining);
    }

    if (data.total_time_worked !== undefined) {
      updates.push('total_time_worked = ?');
      params.push(data.total_time_worked);
    }

    params.push(id);

    await pool.execute(
      `UPDATE assessment_user_mappings SET ${updates.join(', ')} WHERE id = ?`,
      params
    );
  }

  /**
   * Sync assignment weightages from segment mark overrides (for in-progress attempts).
   */
  static async syncAssignmentWeightages(mapping_id) {
    const [assignments] = await pool.execute(
      `SELECT id, assessment_segment_id, question_type, question_id, weightage
       FROM user_question_assignments
       WHERE assessment_user_mapping_id = ?`,
      [mapping_id]
    );

    for (const a of assignments) {
      let resolved = Number(a.weightage) || 1;
      if (a.question_type === 'PROGRAMMING') {
        const [rows] = await pool.execute(
          `SELECT spq.positive_marks, spq.weightage_override, q.points as default_weightage
           FROM segment_programming_questions spq
           JOIN programming_questions pq ON spq.programming_question_id = pq.id
           JOIN questions q ON pq.question_id = q.id
           WHERE spq.assessment_segment_id = ? AND pq.id = ?`,
          [a.assessment_segment_id, a.question_id]
        );
        if (rows[0]) resolved = resolveSegmentQuestionWeight(rows[0]);
      } else if (a.question_type === 'MCQ') {
        const [rows] = await pool.execute(
          `SELECT smq.positive_marks, smq.weightage_override, q.points as default_weightage
           FROM segment_mcq_questions smq
           JOIN mcq_multiselect_questions mq ON smq.mcq_question_id = mq.id
           JOIN questions q ON mq.question_id = q.id
           WHERE smq.assessment_segment_id = ? AND mq.id = ?`,
          [a.assessment_segment_id, a.question_id]
        );
        if (rows[0]) resolved = resolveSegmentQuestionWeight(rows[0]);
      }
      if (resolved !== Number(a.weightage)) {
        await pool.execute(
          'UPDATE user_question_assignments SET weightage = ? WHERE id = ?',
          [resolved, a.id]
        );
      }
    }

    const [maxScore] = await pool.execute(
      'SELECT SUM(weightage) as total FROM user_question_assignments WHERE assessment_user_mapping_id = ?',
      [mapping_id]
    );
    await pool.execute(
      'UPDATE assessment_user_mappings SET max_possible_score = ? WHERE id = ?',
      [maxScore[0]?.total || 0, mapping_id]
    );
  }

  /**
   * Submit assessment
   */
  static async submitAssessment(id) {
    const mapping = await this.findById(id);
    if (!mapping) throw new Error('Mapping not found');

    if (mapping.status === 'COMPLETED' || mapping.status === 'SUBMITTED') {
      return this.findById(id);
    }

    // Calculate scores from assigned questions (best submission per question).
    await this.syncAssignmentWeightages(id);
    const scoreResult = await AssessmentSegmentProgress.updateMappingTotalScore(id);
    const scores = {
      total_score: scoreResult.totalScore,
      percentage_score: scoreResult.percentageScore,
      max_possible_score: scoreResult.maxPossibleScore,
      segment_scores: {}
    };

    // Get threshold
    const [scoringConfig] = await pool.execute(
      'SELECT * FROM scoring_configs WHERE assessment_administrator_id = ?',
      [mapping.assessment_administrator_id]
    );

    const threshold = scoringConfig[0]?.threshold_for_pass ?? 40;
    const thresholdType = scoringConfig[0]?.threshold_type || 'PERCENTAGE';
    
    let passed = false;
    if (thresholdType === 'PERCENTAGE') {
      passed = scores.percentage_score >= threshold;
    } else {
      passed = scores.total_score >= threshold;
    }

    await pool.execute(`UPDATE assessment_segment_progress SET status = 'COMPLETED', completed_at = COALESCE(completed_at, NOW()) WHERE assessment_user_mapping_id = ? AND status = 'IN_PROGRESS'`, [id]);
    await pool.execute(
      `UPDATE assessment_user_mappings SET
         status = 'COMPLETED',
         assessment_ended_time = NOW(),
         submitted_at = NOW(),
         total_score = ?,
         percentage_score = ?,
         passed = ?,
         segment_wise_scores = ?
       WHERE id = ? AND status = 'IN_PROGRESS'`,
      [scores.total_score, scores.percentage_score, passed, JSON.stringify(scores.segment_scores), id]
    );

    return this.findById(id);
  }

  /**
   * Calculate scores for a mapping
   */
  static async calculateScores(mapping_id) {
    const mapping = await this.findById(mapping_id);
    if (!mapping) throw new Error('Mapping not found');

    // Get scoring config for negative marking
    const [scoringConfig] = await pool.execute(
      'SELECT * FROM scoring_configs WHERE assessment_administrator_id = ?',
      [mapping.assessment_administrator_id]
    );
    const negativeMarkingEnabled = scoringConfig[0]?.negative_marking_enabled || false;
    const negativeMarkPercentage = scoringConfig[0]?.negative_mark_percentage || 0;

    // First, calculate scores for any MCQ submissions that don't have scores yet (from mcq_submissions table)
    const [uncalculatedMCQ] = await pool.execute(
      `SELECT ms.id,
              ms.mcq_question_id,
              ms.last_selected_options,
              ms.correct_options,
              uqa.weightage,
              mq.id as mcq_id
       FROM mcq_submissions ms
       LEFT JOIN mcq_multiselect_questions mq
         ON mq.question_id = ms.mcq_question_id OR mq.id = ms.mcq_question_id
       LEFT JOIN user_question_assignments uqa
         ON (uqa.question_id = ms.mcq_question_id OR uqa.question_id = mq.id)
         AND uqa.assessment_user_mapping_id = ms.assessment_user_mapping_id
         AND uqa.question_type = 'MCQ'
       WHERE ms.assessment_user_mapping_id = ?
         AND ms.last_score IS NULL
         AND ms.last_selected_options IS NOT NULL`,
      [mapping_id]
    );

    for (const sub of uncalculatedMCQ) {
      try {
        // Get correct options for this MCQ
        const mcqId = sub.mcq_id || sub.mcq_question_id;
        const [correctOptions] = await pool.execute(
          `SELECT id FROM options WHERE mcq_multiselect_question_id = ? AND is_correct = 1`,
          [mcqId]
        );
        const correctIds = correctOptions.map(o => o.id).sort((a, b) => a - b);
        
        // Parse selected options
        let selectedOpts = sub.last_selected_options;
        if (typeof selectedOpts === 'string') {
          try { selectedOpts = JSON.parse(selectedOpts); } catch (e) { selectedOpts = []; }
        }
        
        // Get selected option IDs
        const selectedIds = (Array.isArray(selectedOpts) ? selectedOpts : [])
          .map(id => parseInt(id))
          .filter(id => !isNaN(id))
          .sort((a, b) => a - b);

        // Check if selected matches correct
        const isCorrect = correctIds.length === selectedIds.length && 
                          correctIds.every((id, idx) => id === selectedIds[idx]);

        // Calculate score
        const marks = sub.weightage || 1;
        let score = 0;
        if (isCorrect) {
          score = marks;
        } else if (selectedIds.length > 0 && negativeMarkingEnabled) {
          score = -(marks * negativeMarkPercentage / 100);
        }

        // Update the mcq_submission with calculated score
        await pool.execute(
          `UPDATE mcq_submissions SET is_correct = ?, last_score = ?, best_score = GREATEST(COALESCE(best_score, 0), ?) WHERE id = ?`,
          [isCorrect, score, score, sub.id]
        );
      } catch (e) {
        console.error('Error calculating MCQ score:', e);
      }
    }

    // Get segment progress
    const [segments] = await pool.execute(
      `SELECT asp.*, aseg.name as segment_name
       FROM assessment_segment_progress asp
       JOIN assessment_segments aseg ON asp.assessment_segment_id = aseg.id
       WHERE asp.assessment_user_mapping_id = ?`,
      [mapping_id]
    );

    let totalScore = 0;
    const segmentScores = {};

    for (const segment of segments) {
      // Get MCQ submissions from mcq_submissions table
      const [mcqSubmissions] = await pool.execute(
        `SELECT ms.*, uqa.weightage, mq.id as mcq_id
         FROM mcq_submissions ms
         LEFT JOIN mcq_multiselect_questions mq
           ON mq.question_id = ms.mcq_question_id OR mq.id = ms.mcq_question_id
         LEFT JOIN user_question_assignments uqa
           ON (uqa.question_id = ms.mcq_question_id OR uqa.question_id = mq.id)
           AND uqa.assessment_user_mapping_id = ms.assessment_user_mapping_id
           AND uqa.question_type = 'MCQ'
         WHERE ms.assessment_user_mapping_id = ?
           AND ms.assessment_segment_id = ?`,
        [mapping_id, segment.assessment_segment_id]
      );

      // Get programming submissions from programming_submissions table
      const [progSubmissions] = await pool.execute(
        `SELECT ps.*, uqa.weightage
         FROM programming_submissions ps
         LEFT JOIN user_question_assignments uqa ON ps.programming_question_id = uqa.question_id 
           AND uqa.assessment_user_mapping_id = ps.assessment_user_mapping_id
           AND uqa.question_type = 'PROGRAMMING'
         WHERE ps.assessment_user_mapping_id = ?
           AND ps.assessment_segment_id = ?`,
        [mapping_id, segment.assessment_segment_id]
      );

      let segmentScore = 0;

      // Calculate MCQ scores
      for (const sub of mcqSubmissions) {
        if (sub.last_score !== null && sub.last_score !== undefined) {
          segmentScore += parseFloat(sub.last_score);
        } else if (sub.is_correct === true || sub.is_correct === 1) {
          segmentScore += sub.weightage || 0;
        } else if (negativeMarkingEnabled && sub.last_selected_options && sub.is_correct === false) {
          segmentScore -= ((sub.weightage || 0) * negativeMarkPercentage / 100);
        }
      }

      // Calculate Programming scores
      for (const sub of progSubmissions) {
        if (sub.last_score !== null && sub.last_score !== undefined) {
          segmentScore += parseFloat(sub.last_score);
        }
      }

      // Ensure score doesn't go negative
      segmentScore = Math.max(0, segmentScore);

      // Update segment progress
      await pool.execute(
        'UPDATE assessment_segment_progress SET score = ? WHERE id = ?',
        [segmentScore, segment.id]
      );

      totalScore += segmentScore;

      // Get segment total possible score
      const [segmentMaxScore] = await pool.execute(
        'SELECT SUM(weightage) as total FROM user_question_assignments WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?',
        [mapping_id, segment.assessment_segment_id]
      );

      segmentScores[`segment_${segment.assessment_segment_id}`] = {
        segmentId: segment.assessment_segment_id,
        name: segment.segment_name,
        obtained: segmentScore,
        total: segmentMaxScore[0].total || 0,
        percentage: segmentMaxScore[0].total ? (segmentScore / segmentMaxScore[0].total * 100).toFixed(2) : 0,
        timeUsed: segment.time_used,
        mcq_count: mcqSubmissions.length,
        programming_count: progSubmissions.length
      };
    }

    const percentageScore = mapping.max_possible_score > 0 
      ? (totalScore / mapping.max_possible_score * 100).toFixed(2)
      : 0;

    return {
      total_score: totalScore,
      max_possible_score: mapping.max_possible_score,
      percentage_score: parseFloat(percentageScore),
      segment_scores: segmentScores
    };
  }

  /**
   * Update status
   */
  static async updateStatus(id, status) {
    await pool.execute(
      'UPDATE assessment_user_mappings SET status = ? WHERE id = ?',
      [status, id]
    );
    return true;
  }

  /**
   * Update current segment index
   */
  static async updateSegmentIndex(id, segment_index) {
    await pool.execute(
      'UPDATE assessment_user_mappings SET current_segment_index = ? WHERE id = ?',
      [segment_index, id]
    );
    return true;
  }

  /**
   * Save progress (called periodically during assessment)
   */
  static async saveProgress(id, data) {
    const updates = ['last_activity_at = NOW()'];
    const params = [];

    if (data.current_segment_index !== undefined) {
      updates.push('current_segment_index = ?');
      params.push(data.current_segment_index);
    }

    if (data.current_question_index !== undefined) {
      updates.push('current_question_index = ?');
      params.push(data.current_question_index);
    }

    

    if (data.time_remaining !== undefined) {
      updates.push('time_remaining = ?');
      params.push(data.time_remaining);
    }

    if (data.segment_time_remaining !== undefined) {
      updates.push('segment_time_remaining = ?');
      params.push(data.segment_time_remaining);
    }

    if (data.total_time_worked !== undefined) {
      updates.push('total_time_worked = ?');
      params.push(data.total_time_worked);
    }

    params.push(id);

    await pool.execute(
      `UPDATE assessment_user_mappings SET ${updates.join(', ')} WHERE id = ?`,
      params
    );

    // Segment-level progress is only updated when the caller supplies a segment_id
    // (periodic auto-save from the take screen). nextSegment and similar flows update
    // segment progress through dedicated helpers instead.
    if (data.segment_id != null) {
      await pool.execute(
        `UPDATE assessment_segment_progress
         SET time_used = ?, current_question_index = ?, time_remaining = ?
         WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?`,
        [
          data.time_spent ?? 0,
          data.current_question_index ?? 0,
          data.segment_time_remaining ?? 0,
          id,
          data.segment_id
        ]
      );
    }

    return true;
  }

  /**
   * Resume assessment (increment resume count)
   */
  static async resume(id) {
    await pool.execute(
      `UPDATE assessment_user_mappings 
       SET resume_count = COALESCE(resume_count, 0) + 1, 
           last_activity_at = NOW()
       WHERE id = ?`,
      [id]
    );
    return true;
  }

  /**
   * Increment attempt count (when trying to re-open)
   */
  static async incrementAttemptCount(id) {
    await pool.execute(
      `UPDATE assessment_user_mappings 
       SET attempt_count = COALESCE(attempt_count, 0) + 1
       WHERE id = ?`,
      [id]
    );
    return true;
  }

  /**
   * Mark mail sent
   */
  static async markMailSent(id) {
    await pool.execute(
      'UPDATE assessment_user_mappings SET mail_sent_at = NOW() WHERE id = ?',
      [id]
    );
    return true;
  }

  /**
   * Submit feedback
   */
  static async submitFeedback(id, { rating, comment }) {
    const [result] = await pool.execute(
      'UPDATE assessment_user_mappings SET feedback_rating = ?, feedback_comment = ? WHERE id = ? AND feedback_rating IS NULL',
      [rating, comment ?? null, id]
    );
    return result.affectedRows === 1;
  }

  /**
   * Delete mapping
   */
  static async delete(id) {
    await pool.execute('DELETE FROM assessment_user_mappings WHERE id = ?', [id]);
    return true;
  }

  /**
   * Increment tab switch count
   */
  static async incrementTabSwitch(id) {
    await pool.execute(
      'UPDATE assessment_user_mappings SET tab_switch_count = tab_switch_count + 1, last_activity_at = NOW() WHERE id = ?',
      [id]
    );

    // Check if should disqualify
    const mapping = await this.findById(id);
    const [proctoringConfig] = await pool.execute(
      'SELECT max_tab_switch_allowed FROM proctoring_configs WHERE assessment_administrator_id = ?',
      [mapping.assessment_administrator_id]
    );

    const maxAllowed = proctoringConfig[0]?.max_tab_switch_allowed ?? -1;
    if (maxAllowed !== -1 && mapping.tab_switch_count >= maxAllowed) {
      await this.updateStatus(id, 'DISQUALIFIED');
      return { disqualified: true, count: mapping.tab_switch_count + 1 };
    }

    return { disqualified: false, count: mapping.tab_switch_count + 1 };
  }

  /**
   * Resume assessment
   */
  static async resumeAssessment(id) {
    const mapping = await this.findById(id);
    if (!mapping) throw new Error('Mapping not found');

    if (mapping.status !== 'IN_PROGRESS') {
      throw new Error('Cannot resume - assessment is not in progress');
    }

    // Check resume window
    const [accessConfig] = await pool.execute(
      'SELECT * FROM access_configs WHERE assessment_administrator_id = ?',
      [mapping.assessment_administrator_id]
    );

    if (!accessConfig[0]?.allow_resume) {
      throw new Error('Resume is not allowed for this assessment');
    }

    const resumeWindow = accessConfig[0]?.resume_window_minutes || 30;
    const lastActivity = new Date(mapping.last_activity_at);
    const now = new Date();
    const minutesSinceLastActivity = (now - lastActivity) / (1000 * 60);

    if (minutesSinceLastActivity > resumeWindow) {
      await this.updateStatus(id, 'ABANDONED');
      throw new Error('Resume window has expired');
    }

    await pool.execute(
      'UPDATE assessment_user_mappings SET resume_count = resume_count + 1, last_activity_at = NOW() WHERE id = ?',
      [id]
    );

    return this.findById(id);
  }

  /**
   * Extend remaining time for an in-progress attempt (admin).
   * Respects timing_mode: OVERALL, SEGMENT_WISE, or BOTH.
   */
  static async extendTime(id, extraSeconds, timingMode = 'OVERALL') {
    const mapping = await this.findById(id);
    if (!mapping) throw new Error('Mapping not found');
    if (mapping.status !== 'IN_PROGRESS') {
      throw new Error('Can only extend time for in-progress attempts');
    }

    const seconds = Math.max(0, Number(extraSeconds) || 0);
    if (seconds <= 0) throw new Error('Extension must be a positive number of seconds');

    const extendOverall = timingMode === 'OVERALL' || timingMode === 'BOTH';
    const extendSegment = timingMode === 'SEGMENT_WISE' || timingMode === 'BOTH';

    if (extendOverall) {
      await pool.execute(
        `UPDATE assessment_user_mappings
         SET time_remaining = COALESCE(time_remaining, 0) + ?
         WHERE id = ?`,
        [seconds, id]
      );
    }

    if (extendSegment) {
      await pool.execute(
        `UPDATE assessment_user_mappings
         SET segment_time_remaining = COALESCE(segment_time_remaining, 0) + ?
         WHERE id = ?`,
        [seconds, id]
      );

      const [segRows] = await pool.execute(
        `SELECT aseg.id
         FROM assessment_segments aseg
         JOIN assessment_administrators aa ON aa.assessment_id = aseg.assessment_id
         JOIN assessment_user_mappings aum ON aum.assessment_administrator_id = aa.id
         WHERE aum.id = ?
         ORDER BY aseg.sequence_order ASC`,
        [id]
      );
      const segIndex = mapping.current_segment_index || 0;
      const currentSeg = segRows[segIndex];
      if (currentSeg) {
        await pool.execute(
          `UPDATE assessment_segment_progress
           SET time_remaining = COALESCE(time_remaining, 0) + ?,
               time_allocated = COALESCE(time_allocated, 0) + ?
           WHERE assessment_user_mapping_id = ? AND assessment_segment_id = ?`,
          [seconds, seconds, id, currentSeg.id]
        );
      }
    }

    return this.findById(id);
  }

  /**
   * Refresh violation count (allow disqualified user to continue)
   */
  static async refreshViolation(mappingId) {
    const mapping = await this.findById(mappingId);
    if (!mapping) throw new Error('Mapping not found');

    // Increment refresh_violation_count
    await pool.execute(
      `UPDATE assessment_user_mappings 
       SET refresh_violation_count = COALESCE(refresh_violation_count, 1) + 1,
           tab_switch_count = 0,
           status = 'IN_PROGRESS'
       WHERE id = ?`,
      [mappingId]
    );

    // Reset metadata in proctoring_logs - mark old logs as part of previous violation cycle
    // We do this by updating the metadata to include the cycle info
    await pool.execute(
      `UPDATE proctoring_logs 
       SET metadata = JSON_SET(COALESCE(metadata, '{}'), '$.violation_cycle', ?)
       WHERE assessment_user_mapping_id = ? 
       AND (metadata IS NULL OR JSON_EXTRACT(metadata, '$.violation_cycle') IS NULL)`,
      [mapping.refresh_violation_count || 1, mappingId]
    );

    const updatedMapping = await this.findById(mappingId);
    return {
      id: mappingId,
      refresh_violation_count: updatedMapping.refresh_violation_count,
      status: updatedMapping.status
    };
  }

  /**
   * Create a reattempt for a user (by admin)
   */
  static async createReattempt(mappingId) {
    const mapping = await this.findById(mappingId);
    if (!mapping) throw new Error('Mapping not found');

    // Get the maximum attempt number for this user and administrator
    const [maxAttemptRows] = await pool.execute(
      `SELECT MAX(attempt_number) as max_attempt
       FROM assessment_user_mappings
       WHERE user_id = ? AND assessment_administrator_id = ?`,
      [mapping.user_id, mapping.assessment_administrator_id]
    );

    const newAttemptNumber = (maxAttemptRows[0]?.max_attempt || 0) + 1;
    const uniqueId = this.generateUniqueId();

    // Create new mapping record with incremented attempt number
    const [result] = await pool.execute(
      `INSERT INTO assessment_user_mappings 
       (unique_id, assessment_administrator_id, user_id, status, attempt_number, created_at)
       VALUES (?, ?, ?, 'NOT_STARTED', ?, NOW())`,
      [uniqueId, mapping.assessment_administrator_id, mapping.user_id, newAttemptNumber]
    );

    return {
      id: result.insertId,
      unique_id: uniqueId,
      attempt_number: newAttemptNumber
    };
  }

  /**
   * Get the latest attempt mapping for a user and administrator
   */
  static async getLatestAttempt(userId, administratorId) {
    const [rows] = await pool.execute(
      `SELECT * FROM assessment_user_mappings
       WHERE user_id = ? AND assessment_administrator_id = ?
       ORDER BY attempt_number DESC
       LIMIT 1`,
      [userId, administratorId]
    );
    return rows[0];
  }

  /**
   * Create a new attempt for every user whose latest mapping is eligible for reattempt.
   */
  static async bulkCreateReattempts(administratorId) {
    const eligibleStatuses = ['IN_PROGRESS', 'COMPLETED', 'SUBMITTED', 'DISQUALIFIED'];
    const [rows] = await pool.execute(
      `SELECT aum.id, aum.user_id, aum.status
       FROM assessment_user_mappings aum
       INNER JOIN (
         SELECT user_id, MAX(attempt_number) AS max_attempt
         FROM assessment_user_mappings
         WHERE assessment_administrator_id = ?
         GROUP BY user_id
       ) latest ON aum.user_id = latest.user_id
         AND aum.attempt_number = latest.max_attempt
         AND aum.assessment_administrator_id = ?
       ORDER BY aum.user_id ASC`,
      [administratorId, administratorId]
    );

    let created = 0;
    let skipped = 0;
    const results = [];

    for (const row of rows) {
      if (!eligibleStatuses.includes(row.status)) {
        skipped += 1;
        continue;
      }
      const result = await this.createReattempt(row.id);
      created += 1;
      results.push({
        user_id: row.user_id,
        mapping_id: result.id,
        attempt_number: result.attempt_number
      });
    }

    return { created, skipped, total: rows.length, results };
  }

  /**
   * Get total attempts count for a user and administrator
   */
  static async getTotalAttempts(userId, administratorId) {
    const [rows] = await pool.execute(
      `SELECT COUNT(*) as total, MAX(attempt_number) as max_attempt
       FROM assessment_user_mappings
       WHERE user_id = ? AND assessment_administrator_id = ?`,
      [userId, administratorId]
    );
    return {
      total: rows[0]?.total || 0,
      max_attempt: rows[0]?.max_attempt || 0
    };
  }
}

module.exports = AssessmentUserMapping;
