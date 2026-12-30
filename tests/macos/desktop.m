// Exercise the actual AppKit shutdown handshake without a visible window or Python workspace.
#import "../../apps/macos/ChemCode.h"
#import "../../apps/macos/WorkerPaths.h"

@interface StartupTest : ChemCode
@property(nonatomic) BOOL sawTimeout;
@property(nonatomic) BOOL sawExit;
@end

@implementation StartupTest

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSArray *login = @[@"/login/tools", @"/opt/homebrew/bin", @"/usr/bin"];
    NSString *standard = ChemWorkerPath(@{@"PATH":@"/usr/bin:/bin"}, @"/test", login);
    NSString *custom = ChemWorkerPath(@{@"PATH":@"/chosen/bin:/bin"}, @"/test", login);
    if (![standard hasPrefix:@"/login/tools:/opt/homebrew/bin:/usr/bin:"] ||
        ![custom hasPrefix:@"/chosen/bin:/bin:/login/tools:"] ||
        [custom componentsSeparatedByString:@"/opt/homebrew/bin"].count != 2 ||
        ![standard containsString:@"/test/.local/bin"]) {
        NSLog(@"Worker PATH ordering or deduplication changed");
        exit(6);
    }
    // Toolbar commands keep native symbols with a shared canvas. The title is a
    // text button with its own small disclosure indicator.
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"TestWorkbench"];
    for (NSString *key in self.toolbarSymbols) {
        NSToolbarItem *item = [self toolbar:toolbar itemForItemIdentifier:key
                                 willBeInsertedIntoToolbar:YES];
        if ([key isEqual:@"chat-summary-toggle"]) {
            if (![item.view isKindOfClass:ChemChatTitleButton.class] ||
                item.view.intrinsicContentSize.height < 28) exit(4);
        } else if (!item.image.isTemplate || !NSEqualSizes(item.image.size, NSMakeSize(32, 32)) ||
                   item.action != @selector(toolbarCommand:) || item.target != self) {
            NSLog(@"Toolbar image or command missing for %@", key);
            exit(5);
        }
    }

    // The child's lifetime follows the same input pipe used by chemistry_agent.desktop.
    NSPipe *pipe = [NSPipe pipe];
    self.worker = [NSTask new];
    self.worker.executableURL = [NSURL fileURLWithPath:@"/bin/cat"];
    self.worker.standardInput = pipe;
    self.worker.standardOutput = NSFileHandle.fileHandleWithNullDevice;
    self.workerInput = pipe.fileHandleForWriting;
    __weak StartupTest *owner = self;
    self.worker.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            owner.sawExit = YES;
            [owner workerExited];
        });
    };
    NSError *error = nil;
    if (![self.worker launchAndReturnError:&error]) {
        NSLog(@"Worker fixture did not start: %@", error);
        exit(2);
    }
    [pipe.fileHandleForReading closeFile];
    dispatch_async(dispatch_get_main_queue(), ^{
        [self checkWorkspaceUntil:NSDate.distantPast];
    });
}

- (void)presentStartupError:(NSString *)detail {
    self.sawTimeout = self.worker.running && [detail containsString:@"超时"];
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    if (!self.sawTimeout || !self.sawExit || self.worker || !self.stopping) exit(3);
    puts("startup-timeout:ok");
    fflush(stdout);
}
@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        __attribute__((objc_precise_lifetime)) StartupTest *delegate = [StartupTest new];
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyProhibited];
        [app run];
        app.delegate = nil;
    }
    return 0;
}
