#import "WindowViews.h"

// The web workspace supplies sRGB colors for both appearances. Keep the
// initial colors in sync with the Graphite fallback before the first paint.
static const NSUInteger GraphiteLight = 0xffffff, GraphiteDark = 0x181818;
static NSUInteger shellLight = GraphiteLight, shellDark = GraphiteDark;

static NSUInteger ChemCanvasRGB(id input, NSUInteger fallback) {
    if (![input isKindOfClass:NSNumber.class] || [input doubleValue] < 0 || [input doubleValue] > 0xffffff)
        return fallback;
    return [input unsignedIntegerValue];
}

void ChemSetCanvasColors(id light, id dark) {
    shellLight = ChemCanvasRGB(light, GraphiteLight);
    shellDark = ChemCanvasRGB(dark, GraphiteDark);
}

NSColor *ChemShellBackgroundColor(void) {
    NSUInteger light = shellLight, dark = shellDark;
    return [NSColor colorWithName:nil dynamicProvider:^NSColor *(NSAppearance *appearance) {
        NSAppearanceName match = [appearance bestMatchFromAppearancesWithNames:@[
            NSAppearanceNameDarkAqua,
            NSAppearanceNameAqua,
        ]];
        NSUInteger rgb = [match isEqualToString:NSAppearanceNameDarkAqua] ? dark : light;
        return [NSColor colorWithSRGBRed:((rgb >> 16) & 255) / 255.0
                                  green:((rgb >> 8) & 255) / 255.0
                                   blue:(rgb & 255) / 255.0 alpha:1.0];
    }];
}

@implementation ChemSplashView

- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    self.wantsLayer = YES;
    self.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

    NSStackView *stack = [[NSStackView alloc] init];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeCenterX;
    stack.spacing = 16;
    stack.translatesAutoresizingMaskIntoConstraints = NO;

    NSImageView *icon = [NSImageView imageViewWithImage:NSApp.applicationIconImage];
    icon.imageScaling = NSImageScaleProportionallyUpOrDown;
    icon.translatesAutoresizingMaskIntoConstraints = NO;
    [NSLayoutConstraint activateConstraints:@[
        [icon.widthAnchor constraintEqualToConstant:64],
        [icon.heightAnchor constraintEqualToConstant:64],
    ]];

    NSProgressIndicator *indicator = [[NSProgressIndicator alloc] init];
    indicator.style = NSProgressIndicatorStyleSpinning;
    indicator.controlSize = NSControlSizeSmall;
    [indicator sizeToFit];
    [indicator startAnimation:nil];
    self.indicator = indicator;

    [stack addArrangedSubview:icon];
    [stack addArrangedSubview:indicator];
    self.status = [NSTextField labelWithString:@""];
    self.status.textColor = NSColor.secondaryLabelColor;
    self.status.hidden = YES;
    [stack addArrangedSubview:self.status];
    self.openCurrent = [NSButton buttonWithTitle:@"先处理当前任务" target:nil action:@selector(openPendingWork:)];
    self.openCurrent.hidden = YES;
    [stack addArrangedSubview:self.openCurrent];
    [self addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.centerXAnchor constraintEqualToAnchor:self.centerXAnchor],
        [stack.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
    ]];
    return self;
}

- (void)drawRect:(NSRect)dirtyRect {
    [ChemShellBackgroundColor() setFill];
    NSRectFill(dirtyRect);
}

- (BOOL)mouseDownCanMoveWindow {
    return YES;
}

@end

@implementation ChemWebView

- (void)mouseDown:(NSEvent *)event {
    self.lastMouseDownEvent = event;
    [super mouseDown:event];
}

- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)event {
    [super willOpenMenu:menu withEvent:event];
    NSSet<NSString *> *browserItems = [NSSet setWithArray:@[
        @"WKMenuItemIdentifierReload",
        @"WKMenuItemIdentifierGoBack",
        @"WKMenuItemIdentifierGoForward",
        @"WKMenuItemIdentifierOpenLinkInNewWindow",
        @"WKMenuItemIdentifierDownloadLinkedFile",
    ]];
    for (NSInteger index = menu.numberOfItems - 1; index >= 0; index--) {
        NSMenuItem *item = [menu itemAtIndex:index];
        if (item.identifier && [browserItems containsObject:item.identifier]) {
            [menu removeItemAtIndex:index];
        }
    }
    while (menu.numberOfItems > 0 && [menu itemAtIndex:0].isSeparatorItem) {
        [menu removeItemAtIndex:0];
    }
    while (menu.numberOfItems > 0 && [menu itemAtIndex:menu.numberOfItems - 1].isSeparatorItem) {
        [menu removeItemAtIndex:menu.numberOfItems - 1];
    }
    for (NSInteger index = menu.numberOfItems - 1; index > 0; index--) {
        if ([menu itemAtIndex:index].isSeparatorItem && [menu itemAtIndex:index - 1].isSeparatorItem) {
            [menu removeItemAtIndex:index];
        }
    }
}

@end

// Give navigation symbols one even canvas. Draw each SF Symbol at its optical
// size so that the narrow arrows remain narrow at every display scale.
NSImage *ChemToolbarImage(NSImage *symbol) {
    if (!symbol) return nil;
    NSImage *image = [NSImage imageWithSize:NSMakeSize(32, 32) flipped:NO
                            drawingHandler:^BOOL(NSRect rect) {
        NSSize size = symbol.size;
        CGFloat x = round(NSMidX(rect) - size.width / 2);
        CGFloat y = round(NSMidY(rect) - size.height / 2);
        [symbol drawInRect:NSMakeRect(x, y, size.width, size.height)];
        return YES;
    }];
    image.template = YES;
    return image;
}

@implementation ChemChatTitleButton
- (NSSize)intrinsicContentSize {
    NSSize size = super.intrinsicContentSize;
    size.width = MIN(320, size.width + 4);
    size.height = MAX(28, size.height);
    return size;
}
- (void)rightMouseDown:(NSEvent *)event {
    [self performClick:self];
}
@end
