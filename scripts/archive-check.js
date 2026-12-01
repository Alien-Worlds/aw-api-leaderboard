#!/usr/bin/env node
/*
 * Runs the real archive() against a real MongoDB and Redis and checks the result.
 * Unit tests cannot cover this: the bug it guards against was how MongoDB interprets the
 * filter used to remove archived snapshot rows.
 *
 *   node scripts/archive-check.js build/archive/archive-leaderboard.js
 *
 * MONGO_HOST/MONGO_PORT (default localhost:27017), REDIS_HOST/REDIS_PORT (localhost:6379).
 * Run with NODE_PATH pointing at the project's node_modules when started from elsewhere.
 * Uses throwaway databases and flushes the Redis it is pointed at: never aim it at real data.
 */
require('reflect-metadata');
const path = require('path');

const archiveModule = require(path.resolve(process.argv[2] || 'build/archive/archive-leaderboard.js'));
const { MongoSource } = require('@alien-worlds/aw-storage-mongodb');
const { RedisSource } = require('@alien-worlds/aw-storage-redis');
const { LeaderboardSort } = require('@alien-worlds/aw-api-common-leaderboard');

const env = process.env;
const DOCS = 1050;
const BATCH = 100;
const TIMEFRAME = 'daily';
const DATE = '01122026';

const seed = async (mongo, redis, alreadyArchived) => {
  await redis.client.FLUSHALL();
  const docs = Array.from({ length: DOCS }, (_, i) => ({
    wallet_id: `w${String(i).padStart(5, '0')}`,
    username: `u${i}`,
    tlm_gains_total: i,
  }));
  const snapshot = mongo.database.collection(`leaderboard_snapshot_migration_${DATE}_${TIMEFRAME}`);
  await snapshot.insertMany(docs);
  for (const sort of Object.values(LeaderboardSort)) {
    await redis.client.ZADD(
      `migration_${DATE}_${TIMEFRAME}_${sort}`,
      docs.map((doc, i) => ({ score: i, value: doc.wallet_id }))
    );
  }
  if (alreadyArchived) {
    // what a run with the old removal bug leaves behind: every other batch is already archived
    const rows = await snapshot.find({}).sort({ wallet_id: 1 }).toArray();
    const archived = rows.filter((_, i) => Math.floor(i / BATCH) % 2 === 0);
    await mongo.database.collection(`leaderboard_archive_${TIMEFRAME}`).insertMany(archived);
  }
  return snapshot;
};

const scenario = async (name, alreadyArchived) => {
  const mongo = await MongoSource.create({
    database: `archive_check_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
    hosts: [env.MONGO_HOST || 'localhost'],
    ports: [env.MONGO_PORT || '27017'],
  });
  const redis = await RedisSource.create({
    hosts: [env.REDIS_HOST || 'localhost'],
    ports: [env.REDIS_PORT || '6379'],
  });
  try {
    const snapshot = await seed(mongo, redis, alreadyArchived);
    const startedWith = await mongo.database.collection(`leaderboard_archive_${TIMEFRAME}`).countDocuments();
    const log = console.log;
    const error = console.error;
    console.log = () => {};
    console.error = () => {};
    let result;
    try {
      result = await archiveModule.archive(mongo, redis, TIMEFRAME, DATE, BATCH, 3);
    } finally {
      console.log = log;
      console.error = error;
    }
    const archive = mongo.database.collection(`leaderboard_archive_${TIMEFRAME}`);
    const archived = (await archive.distinct('wallet_id')).length;
    const total = await archive.countDocuments();
    const left = await snapshot.countDocuments();
    const problems = [];
    if (result.isFailure) problems.push(`archive() failed: ${result.failure.error.message}`);
    if (archived !== DOCS) problems.push(`${DOCS - archived} of ${DOCS} rows are missing from the archive`);
    if (total !== archived) problems.push(`${total - archived} duplicate rows in the archive`);
    if (left !== 0) problems.push(`${left} rows were not removed from the snapshot`);
    console.log(
      `${problems.length ? 'FAIL' : 'ok  '} ${name}: archive started with ${startedWith}, ` +
        `ended with ${archived}/${DOCS}, snapshot left ${left}` +
        (problems.length ? `\n       - ${problems.join('\n       - ')}` : '')
    );
    return problems.length === 0;
  } finally {
    await redis.client.quit();
    await mongo.client.close();
  }
};

(async () => {
  const results = [
    await scenario('fresh run', false),
    await scenario('re-run after an interrupted run (half already archived)', true),
  ];
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch(error => {
  console.error('archive-check could not run:', error);
  process.exit(2);
});
