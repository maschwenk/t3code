#import "T3CeoVoiceCatch.h"

NSException *_Nullable T3CeoVoiceCatchException(NS_NOESCAPE void (^block)(void)) {
  @try {
    block();
    return nil;
  } @catch (NSException *exception) {
    return exception;
  }
}
