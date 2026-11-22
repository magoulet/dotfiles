# Enable Powerlevel10k instant prompt. Should stay close to the top of ~/.zshrc.
# Initialization code that may require console input (password prompts, [y/n]
# confirmations, etc.) must go above this block; everything else may go below.
if [[ -r "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh" ]]; then
  source "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh"
fi

zmodload zsh/zprof

# Add to PATH
export PATH="$HOME/.local/bin:$PATH"
export PATH="$HOME/.cargo/bin:$PATH"
export PATH="$HOME/go/bin:$PATH"

# Path to your oh-my-zsh installation.
export ZSH="$HOME/.oh-my-zsh"

[[ -f ~/.zshrc.local ]] && source ~/.zshrc.local

# Automatically remove duplicates from these arrays
typeset -U path PATH

ZSH_THEME="powerlevel10k/powerlevel10k"

# Modify the ow (other writable) colors
export LS_COLORS="${LS_COLORS}:ow=01;34:"

DISABLE_AUTO_TITLE="true"

plugins=(
copyfile
copypath
docker
docker-compose
fzf
git
mise
python
rbw
web-search
zsh-autosuggestions
zoxide
)

source $ZSH/oh-my-zsh.sh

export EDITOR=nvim
export VISUAL=nvim

# Aliases
alias cls='clear'
alias cp='cp -arp'
alias df='df -h -x squashfs -x tmpfs -x devtmpfs'
alias dpsa='docker ps -a --format "table {{.ID}}\t{{.Image}}\t{{.Status}}\t{{.Names}}"'
alias ducks='du -cksh * | sort -hr | head -n 15'
alias feh='feh -ZF'
alias l='lsd -l'
alias la='lsd -la'
alias logs='sudo journalctl -b -p err'
alias lorem='curl http://metaphorpsum.com/paragraphs/4'
alias md2clip='wl-paste | md2html | wl-copy'
alias ncloud='nextcloud-manager.sh'
alias nload-main='nload $(\ip route show default | awk "/default/ {print \$5}")'
alias open='xdg-open'
alias q='pi --model thinkingmachines/inkling-small:free -p'
alias rm='rm -i'
alias rsync='rsync -av --progress'
alias x='exit'

# NFS shares
alias lsnfs='mount | grep nfs | awk '\''{print $3}'\'''
alias nfsumount='for m in $(mount | grep nfs | awk '\''{print $3}'\''); do sudo umount $m; done'
alias nfsmount='sudo mount -a -t nfs'

# To customize prompt, run `p10k configure` or edit ~/.p10k.zsh.
[[ ! -f ~/.p10k.zsh ]] || source ~/.p10k.zsh

# Source the .env file if it exists
if [ -f "$HOME/.env" ]; then
    source "$HOME/.env"
fi

# opencode
export PATH=/home/magoulet/.opencode/bin:$PATH
eval "$(atuin init zsh)"
