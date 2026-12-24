#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <errno.h>
#include <spawn.h>
#include <sys/wait.h>

extern char **environ;

static void check(OSStatus status, const char *operation) {
  if (status == errSecSuccess) return;
  NSString *message = CFBridgingRelease(SecCopyErrorMessageString(status, NULL));
  fprintf(stderr, "%s (%d): %s\n", operation, (int)status, message.UTF8String ?: "unknown error");
  exit(1);
}

static int signBundle(char *keychain, char *fingerprint, char *bundle) {
  char *args[] = { "/usr/bin/codesign", "--force", "--deep", "--timestamp=none",
                   "--keychain", keychain, "--sign", fingerprint, bundle, NULL };
  pid_t child;
  int result = posix_spawn(&child, args[0], NULL, NULL, args, environ);
  if (result != 0) {
    fprintf(stderr, "Could not run codesign: %s\n", strerror(result));
    return 1;
  }
  int status;
  pid_t waited;
  do {
    waited = waitpid(child, &status, 0);
  } while (waited < 0 && errno == EINTR);
  return waited == child && WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

int main(int argc, char *argv[]) {
  @autoreleasepool {
    if (argc != 5) return 2;
    NSData *passwordData = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
    NSString *password = [[NSString alloc] initWithData:passwordData encoding:NSASCIIStringEncoding];
    NSData *container = [NSData dataWithContentsOfFile:@(argv[2])];
    if (password.length != 64 || container.length == 0) {
      fputs("Cannot read the local build signing identity.\n", stderr);
      return 1;
    }

    check(SecKeychainSetUserInteractionAllowed(false), "Set importer interaction policy");
    SecTrustedApplicationRef codesign = NULL;
    check(SecTrustedApplicationCreateFromPath("/usr/bin/codesign", &codesign), "Identify codesign");
    NSArray *trusted = @[(__bridge id)codesign];
    SecAccessRef access = NULL;
    check(SecAccessCreate(CFSTR("Friend Local Build Signing"), (__bridge CFArrayRef)trusted, &access),
          "Restrict build signing key access to codesign");
    CFRelease(codesign);

    uint8_t random[32];
    check(SecRandomCopyBytes(kSecRandomDefault, sizeof random, random), "Generate temporary keychain password");
    NSString *keychainPassword = [[NSData dataWithBytes:random length:sizeof random] base64EncodedStringWithOptions:0];
    memset_s(random, sizeof random, 0, sizeof random);
    SecKeychainRef keychain = NULL;
    // Creating a private keychain through Security.framework leaves search preferences alone.
    check(SecKeychainCreate(argv[1], (UInt32)keychainPassword.length, keychainPassword.UTF8String,
                            false, NULL, &keychain), "Create temporary signing keychain");

    SecItemImportExportKeyParameters options = {
      .version = SEC_KEY_IMPORT_EXPORT_PARAMS_VERSION,
      .passphrase = (__bridge CFStringRef)password,
      .accessRef = access,
    };
    SecExternalFormat format = kSecFormatPKCS12;
    SecExternalItemType type = kSecItemTypeAggregate;
    OSStatus imported = SecItemImport((__bridge CFDataRef)container, NULL, &format, &type, 0, &options, keychain, NULL);
    CFRelease(access);
    int result = imported == errSecSuccess ? signBundle(argv[1], argv[3], argv[4]) : 1;
    OSStatus locked = SecKeychainLock(keychain);
    CFRelease(keychain);
    check(imported, "Import build signing identity");
    check(locked, "Lock temporary signing keychain");
    return result;
  }
}
