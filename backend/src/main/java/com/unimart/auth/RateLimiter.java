package com.unimart.auth;

import com.unimart.http.ApiException;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Iterator;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Bounded fixed-window in-memory rate limiter for authentication endpoints.
 * Supports injectable Clock for deterministic tests.
 */
public class RateLimiter {
  private static final int MAX_BUCKETS = 10_000;

  private static final class Bucket {
    Instant windowStart;
    int count;

    Bucket(Instant windowStart) {
      this.windowStart = windowStart;
      this.count = 0;
    }
  }

  private final Clock clock;
  private final ConcurrentHashMap<String, Bucket> buckets = new ConcurrentHashMap<>();

  public RateLimiter() {
    this(Clock.systemUTC());
  }

  public RateLimiter(Clock clock) {
    this.clock = Objects.requireNonNull(clock, "Clock cannot be null");
  }

  public void checkAndConsume(String key, int maxAttempts, Duration window, String safeMessage) {
    Instant now = clock.instant();
    if (buckets.size() > MAX_BUCKETS) {
      pruneExpired(now, window);
    }

    Bucket bucket = buckets.computeIfAbsent(key, ignored -> new Bucket(now));
    synchronized (bucket) {
      Instant windowEnd = bucket.windowStart.plus(window);
      if (!now.isBefore(windowEnd)) {
        bucket.windowStart = now;
        bucket.count = 0;
        windowEnd = now.plus(window);
      }

      if (bucket.count >= maxAttempts) {
        long retryAfter = Math.max(1L, Duration.between(now, windowEnd).toSeconds());
        throw ApiException.tooManyRequests(safeMessage, retryAfter);
      }

      bucket.count += 1;
    }
  }

  /**
   * Checks whether an already-recorded counter has reached {@code maxAttempts} without incrementing it.
   * Use alongside {@link #recordAttempt(String, Duration)} so successful logins do not consume failure quota.
   */
  public void checkNotExceeded(String key, int maxAttempts, Duration window, String safeMessage) {
    Instant now = clock.instant();
    Bucket bucket = buckets.get(key);
    if (bucket == null) {
      return;
    }
    synchronized (bucket) {
      Instant windowEnd = bucket.windowStart.plus(window);
      if (!now.isBefore(windowEnd)) {
        bucket.windowStart = now;
        bucket.count = 0;
        return;
      }
      if (bucket.count >= maxAttempts) {
        long retryAfter = Math.max(1L, Duration.between(now, windowEnd).toSeconds());
        throw ApiException.tooManyRequests(safeMessage, retryAfter);
      }
    }
  }

  /**
   * Records a single attempt (e.g. failed credential check) into the bucket's current window.
   */
  public void recordAttempt(String key, Duration window) {
    Instant now = clock.instant();
    if (buckets.size() > MAX_BUCKETS) {
      pruneExpired(now, window);
    }

    Bucket bucket = buckets.computeIfAbsent(key, ignored -> new Bucket(now));
    synchronized (bucket) {
      Instant windowEnd = bucket.windowStart.plus(window);
      if (!now.isBefore(windowEnd)) {
        bucket.windowStart = now;
        bucket.count = 0;
      }
      bucket.count += 1;
    }
  }

  public void reset(String key) {
    if (key != null) {
      buckets.remove(key);
    }
  }

  public void clearAll() {
    buckets.clear();
  }

  private void pruneExpired(Instant now, Duration maxAge) {
    Iterator<Map.Entry<String, Bucket>> it = buckets.entrySet().iterator();
    while (it.hasNext()) {
      Map.Entry<String, Bucket> entry = it.next();
      Bucket b = entry.getValue();
      synchronized (b) {
        if (!now.isBefore(b.windowStart.plus(maxAge))) {
          it.remove();
        }
      }
    }
  }
}
