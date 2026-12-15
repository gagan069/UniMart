package com.unimart.model;

import java.time.Instant;

/**
 * Active authenticated session joined with its authoritative user row.
 */
public record AuthSession(
    long sessionId,
    AuthUser user,
    boolean rememberMe,
    Instant expiresAt,
    Instant createdAt
) {}
