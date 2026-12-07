package com.unimart.cli;

import com.unimart.auth.AuthValidator;
import com.unimart.auth.PasswordHasher;
import com.unimart.config.AppConfig;
import com.unimart.dao.UserDao;
import com.unimart.db.DatabaseManager;
import com.unimart.db.DatabaseReadiness;
import com.unimart.model.AuthUser;

import java.io.BufferedReader;
import java.io.Console;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;

/**
 * Local CLI tool for provisioning or promoting a genuine Campus Admin account
 * and optionally verifying a registered student account when email SMTP is unconfigured.
 * Passwords are entered interactively and never stored in source code or migrations.
 */
public final class AdminProvisionCli {
  private AdminProvisionCli() {}

  public static void main(String[] args) throws Exception {
    if (args.length == 0 || hasFlag(args, "--help")) {
      printUsage();
      return;
    }

    AppConfig config = AppConfig.load();
    DatabaseManager dbManager = new DatabaseManager(config);
    DatabaseReadiness readiness = dbManager.checkReadiness();
    if (!readiness.ready()) {
      System.err.println("[CLI] Database not ready (" + dbManager.safeJdbcTarget() + "): " + readiness.message());
      System.exit(1);
    }

    UserDao userDao = new UserDao(dbManager);
    Map<String, String> flags = parseFlags(args);

    if (flags.containsKey("--verify-email")) {
      String email = AuthValidator.normalizeEmail(flags.get("--verify-email"));
      boolean updated = userDao.markEmailVerifiedByEmail(email, Instant.now());
      if (!updated) {
        System.err.println("[CLI] No user found with email: " + email);
        System.exit(1);
      }
      System.out.println("[CLI] Verified email for user: " + email);
      return;
    }

    String email = AuthValidator.normalizeEmail(flags.get("--email"));
    String name = flags.containsKey("--name")
        ? AuthValidator.validateFullName(flags.get("--name"), false)
        : "Campus Admin";
    String studentId = flags.getOrDefault("--student-id", "ADMIN-001").trim();
    String department = AuthValidator.normalizeOptionalDepartment(flags.getOrDefault("--department", "Administration"));

    String password = promptPasswordConfirmed();
    AuthValidator.validateNewPassword(password);
    String passwordHash = new PasswordHasher().hash(password);

    AuthUser admin = userDao.upsertAdminAccount(name, email, studentId, department, passwordHash, Instant.now());
    System.out.println("[CLI] Admin account ready: id=" + admin.id()
        + ", email=" + admin.email()
        + ", role=" + admin.role()
        + ", verified=" + admin.isEmailVerified());
  }

  private static String promptPasswordConfirmed() throws IOException {
    Console console = System.console();
    if (console != null) {
      char[] first = console.readPassword("Enter admin password (min %d chars): ", AuthValidator.MIN_PASSWORD_LENGTH);
      if (first == null) {
        throw new IllegalStateException("Password input cancelled.");
      }
      char[] confirm = console.readPassword("Confirm admin password: ");
      if (confirm == null || !String.valueOf(first).equals(String.valueOf(confirm))) {
        throw new IllegalArgumentException("Passwords do not match.");
      }
      return String.valueOf(first);
    }

    BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    System.out.print("Enter admin password (min " + AuthValidator.MIN_PASSWORD_LENGTH + " chars): ");
    System.out.flush();
    String line = reader.readLine();
    if (line == null || line.isEmpty()) {
      throw new IllegalArgumentException("Password is required on standard input.");
    }
    return line;
  }

  private static Map<String, String> parseFlags(String[] args) {
    Map<String, String> map = new HashMap<>();
    for (int i = 0; i < args.length; i++) {
      String arg = args[i];
      if (arg.startsWith("--") && i + 1 < args.length && !args[i + 1].startsWith("--")) {
        map.put(arg, args[++i]);
      }
    }
    return map;
  }

  private static boolean hasFlag(String[] args, String flag) {
    for (String arg : args) {
      if (flag.equals(arg)) return true;
    }
    return false;
  }

  private static void printUsage() {
    System.out.println("UniMart Local Admin Provisioning CLI (M3)");
    System.out.println("Usage:");
    System.out.println("  Create or promote a verified Campus Admin (prompts securely for password):");
    System.out.println("    java -cp target/classes;target/lib/* com.unimart.cli.AdminProvisionCli --email admin@chitkara.edu.in [--name \"Campus Admin\"] [--student-id ADMIN-001]");
    System.out.println("  Verify a registered user's email locally when SMTP is unconfigured:");
    System.out.println("    java -cp target/classes;target/lib/* com.unimart.cli.AdminProvisionCli --verify-email student@chitkara.edu.in");
  }
}
