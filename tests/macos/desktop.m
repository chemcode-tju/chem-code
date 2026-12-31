// Exercise the actual AppKit shutdown handshake without a visible window or Python workspace.
#import "../../apps/macos/ChemCode.h"
#import "../../apps/macos/WorkerPaths.h"
#import <Carbon/Carbon.h>

@interface ReopenProbe : ChemCode
@property(nonatomic) NSUInteger restarts;
@property(nonatomic) NSUInteger failures;
@end

@implementation ReopenProbe
- (void)startLocalWorkerForWake:(BOOL)wake {
    if (wake || self.worker || self.workerInput || self.handshakeDirectory) exit(7);
    self.workerWasBackground = NO;
    self.restarts++;
}
- (void)startupError:(NSString *)detail {
    self.failures++;
}
@end

static void checkReopen(void) {
    for (NSString *program in @[@"/usr/bin/true", @"/usr/bin/false"]) {
        ReopenProbe *app = [ReopenProbe new];
        app.workerWasBackground = YES;
        app.monitorWake = NO;  // Finder reopened the app before the wake was admitted.
        for (NSUInteger index = 0; index < 2; index++) {
            NSTask *worker = [NSTask new];
            worker.executableURL = [NSURL fileURLWithPath:program];
            if (![worker launchAndReturnError:nil]) exit(8);
            [worker waitUntilExit];
            app.worker = worker;
            [app workerExited];
        }
        // Only the first, clean exit from a background worker is retried.
        NSUInteger expected = [program hasSuffix:@"/true"] ? 1 : 0;
        if (app.restarts != expected || app.failures != 2 - expected) exit(9);
    }
}

@interface StartupTest : ChemCode
@property(nonatomic) BOOL sawTimeout;
@property(nonatomic) BOOL sawExit;
@property(nonatomic, copy) NSString *receivedCommand;
@end

@implementation StartupTest

- (void)runDesktopCommand:(NSString *)command fallbackPath:(NSString *)fallbackPath {
    self.receivedCommand = command;
}

- (void)checkMenuKeys {
    [self installMenus];
    // Synthetic NSEvents pass literal menu equivalents. Keep Shift explicit
    // instead of depending on the active input source for letter case.
    for (NSArray *row in @[
        @[@"/", @"shortcuts", @(NSEventModifierFlagCommand), @(kVK_ANSI_Slash)],
        @[@"?", @"prompts", @(NSEventModifierFlagCommand | NSEventModifierFlagShift), @(kVK_ANSI_Slash)],
        @[@"P", @"search", @(NSEventModifierFlagCommand | NSEventModifierFlagShift), @(kVK_ANSI_P)],
        @[@"B", @"marks", @(NSEventModifierFlagCommand | NSEventModifierFlagShift), @(kVK_ANSI_B)],
        @[@"E", @"export", @(NSEventModifierFlagCommand | NSEventModifierFlagShift), @(kVK_ANSI_E)],
    ]) {
        self.receivedCommand = nil;
        NSEvent *key = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
            modifierFlags:[row[2] unsignedIntegerValue] timestamp:0 windowNumber:0 context:nil
            characters:row[0] charactersIgnoringModifiers:row[0] isARepeat:NO keyCode:[row[3] unsignedShortValue]];
        if (![NSApp.mainMenu performKeyEquivalent:key] || ![self.receivedCommand isEqual:row[1]]) {
            NSLog(@"%@ selected %@, expected %@", row[0], self.receivedCommand, row[1]);
            exit(17);
        }
    }
}

- (void)checkWindowTitle {
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 680, 480)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:YES];
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"TestCaptions"];
    toolbar.delegate = self;
    self.window.toolbar = toolbar;
    NSDictionary *summary = @{@"id":@"chat-summary-toggle", @"label":@"对话摘要"};
    NSArray *states = @[
        @{@"title":@"新对话", @"actions":@[]},
        @{@"title":@"主对话", @"actions":@[summary]},
        @{@"title":@"设置", @"actions":@[summary], @"blocked":@YES},
        @{@"title":@"主对话", @"actions":@[summary]},
        @{@"title":@"研究台账", @"actions":@[]},
        @{@"title":@"作业监控", @"actions":@[]},
    ];
    for (NSDictionary *state in states) {
        [self updateToolbar:state];
        NSToolbarItem *item = toolbar.items.firstObject;
        BOOL active = [state[@"title"] isEqual:@"主对话"];
        if (toolbar.items.count != 2 || ![self.window.title isEqual:state[@"title"]] ||
            self.window.titleVisibility != NSWindowTitleHidden || !item.isNavigational) exit(10);
        if (self.toolbarTitleLimit.firstItem != item.view) exit(13);
        for (NSNumber *width in @[@390, @960]) {
            [self.window setContentSize:NSMakeSize(width.doubleValue, 660)];
            [self fitToolbarItems];
            CGFloat limit = self.toolbarTitleLimit.constant;
            if (!self.toolbarTitleLimit.active || limit < 60 ||
                (width.integerValue == 390 ? limit > 90 : limit != 320)) exit(14);
        }
        if (active) {
            ChemChatTitleButton *button = (ChemChatTitleButton *)item.view;
            if (![button isKindOfClass:ChemChatTitleButton.class] || !button.enabled ||
                ![button.title isEqual:self.window.title] || button.font.pointSize != 13) exit(11);
        } else {
            NSTextField *caption = (NSTextField *)item.view;
            if (![caption isKindOfClass:NSTextField.class] || caption.isEditable ||
                ![caption.stringValue isEqual:self.window.title] || caption.font.pointSize != 13) exit(12);
        }
    }
    // A narrow monitor window keeps the same menu, current host and action.
    NSDictionary *scope = @{@"label":@"按服务器筛选", @"choices":@[
        @{@"text":@"全部服务器", @"value":@""},
        @{@"text":@"nd2.invalid", @"value":@"nd2", @"checked":@YES},
    ]};
    [self updateToolbar:@{@"title":@"作业监控", @"workspace":@"monitor", @"scope":scope, @"actions":@[]}];
    NSMenuToolbarItem *filter = (NSMenuToolbarItem *)toolbar.items.lastObject;
    if (![filter isKindOfClass:NSMenuToolbarItem.class] || ![filter.title isEqual:@"nd2.invalid"]) exit(15);
    for (NSNumber *width in @[@390, @820, @390]) {
        [self.window setContentSize:NSMakeSize(width.doubleValue, 660)];
        [self fitToolbarItems];
        BOOL compact = width.integerValue == 390;
        NSMenuItem *selected = filter.menu.itemArray.lastObject;
        if (compact != (filter.image != nil) || compact == filter.showsIndicator ||
            filter.menu.numberOfItems != 2 || selected.state != NSControlStateValueOn ||
            ![selected.representedObject isEqual:@[@"queue-host", @"nd2"]] ||
            ![filter.toolTip isEqual:@"nd2.invalid"]) exit(16);
    }
    self.window.toolbar = nil;
    self.window = nil;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    checkReopen();
    [self checkWindowTitle];
    [self checkMenuKeys];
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
