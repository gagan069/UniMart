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
import java.util.Locale;
import java.util.Map;

/**
 * Local CLI tool for provisioning verified development accounts (admin or student)
 * and locally verifying registered accounts when SMTP is unconfigured.
 * Passwords are entered interactively and never accepted on command-line arguments.
 */
public final class AdminProvisionCli {
  private AdminProvisionCli() {}

  public static void main(String[] args) throws Exception {
    if (args.length == 0 || hasFlag(args, "--help")) {
      printUsage();
      return;
    }
    if (hasFlag(args, "--password") || hasFlag(args, "-p")) {
      System.err.println("[CLI] Passing passwords on command-line arguments is forbidden for security. Omit --password and enter it interactively.");
      System.exit(1);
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
      System.out.println("[CLI] Local dev verification override applied to: " + email + " (local development only; not externally SMTP-verified)");
      return;
    }

    String role = flags.getOrDefault("--role", "admin").trim().toLowerCase(Locale.ROOT);
    if (!"admin".equals(role) && !"student".equals(role)) {
      System.err.println("[CLI] Invalid --role value. Expected 'admin' or 'student'.");
      System.exit(1);
    }

    String email = AuthValidator.normalizeEmail(flags.get("--email"));
    boolean forceUpdate = hasFlag(args, "--force-update");
    userDao.findByEmail(email)
        .filter(AuthUser::isEmailVerified)
        .ifPresent(existing -> {
          if (!forceUpdate) {
            System.err.println("[CLI] Refusing to silently overwrite existing verified account (" + email
                + "). Pass --force-update explicitly if you intend to update this development account.");
            System.exit(1);
          }
        });

    boolean isAdmin = "admin".equals(role);
    String name = flags.containsKey("--name")
        ? AuthValidator.validateFullName(flags.get("--name"), !isAdmin)
        : (isAdmin ? "Campus Admin" : "Dev Student");
    String studentId = isAdmin
        ? flags.getOrDefault("--student-id", "ADMIN-001").trim()
        : AuthValidator.validateStudentId(flags.get("--student-id"));
    String department = AuthValidator.normalizeOptionalDepartment(
        flags.getOrDefault("--department", isAdmin ? "Administration" : "Computer Science & Engineering")
    );

    String password = promptPasswordConfirmed(role, email);
    AuthValidator.validateNewPassword(password);
    String passwordHash = new PasswordHasher().hash(password);

    AuthUser provisioned = userDao.upsertDevelopmentAccount(
        name,
        email,
        studentId,
        department,
        role,
        passwordHash,
        Instant.now()
    );
    System.out.println("[CLI] Locally provisioned verified development account: id=" + provisioned.id()
        + ", role=" + provisioned.role()
        + ", email=" + provisioned.email()
        + ", student_id=" + provisioned.studentId()
        + ", source=local-dev-cli (not externally SMTP-verified)");
  }

  private static String promptPasswordConfirmed(String role, String email) throws IOException {
    Console console = System.console();
    if (console != null) {
      char[] first = console.readPassword(
          "Enter password for %s (%s, min %d chars): ",
          role, email, AuthValidator.MIN_PASSWORD_LENGTH
      );
      if (first == null) {
        throw new IllegalStateException("Password input cancelled.");
      }
      char[] confirm = console.readPassword("Confirm password: ");
      if (confirm == null || !String.valueOf(first).equals(String.valueOf(confirm))) {
        throw new IllegalArgumentException("Passwords do not match.");
      }
      return String.valueOf(first);
    }

    BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    System.out.print("Enter password for " + role + " (" + email + ", min " + AuthValidator.MIN_PASSWORD_LENGTH + " chars): ");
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
    System.out.println("UniMart Local Development Account Provisioning CLI (M3.1)");
    System.out.println("Usage:");
    System.out.println("  Provision or update a verified development administrator (interactive password prompt):");
    System.out.println("    java -cp \"target/classes;target/lib/*\" com.unimart.cli.AdminProvisionCli --role admin --email dev.admin@chitkara.edu.in --name \"Dev Campus Admin\" --student-id ADMIN-001 [--force-update]");
    System.out.println("  Provision or update a verified development student account (interactive password prompt):");
    System.out.println("    java -cp \"target/classes;target/lib/*\" com.unimart.cli.AdminProvisionCli --role student --email dev.student1@chitkara.edu.in --name \"Dev Student One\" --student-id 2110999001 [--force-update]");
    System.out.println("  Locally mark a registered user email as verified when SMTP is unconfigured:");
    System.out.println("    java -cp \"target/classes;target/lib/*\" com.unimart.cli.AdminProvisionCli --verify-email student@chitkara.edu.in");
  }
}
